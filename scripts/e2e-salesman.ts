/**
 * End-to-end verification of Salesman Management against the live API + DB.
 *
 * Covers referral + assisted onboarding attribution, existing-customer guards,
 * order lifecycle (Pending → Confirmed → Shipped → Delivered), payment
 * independence, salesman confirmation/assignment scoping, follow-ups,
 * HRM-backed attendance, transparent performance scoring, admin inspection
 * endpoints and salesman removal semantics.
 *
 * Run with: npx tsx scripts/e2e-salesman.ts
 */
import "dotenv/config";
import crypto from "crypto";
import { query, pool } from "../src/config/db";
import { UserModel } from "../src/models/user.model";
import { hashPassword, sha256 } from "../src/utils/crypto";
import { addDays, todayDhaka } from "../src/utils/hrm-date";

const API = process.env.E2E_API_BASE ?? "http://localhost:5000/api/v1";
const RUN_ID = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`;
const EMAIL_PREFIX = `e2e.${RUN_ID}`;
const PASSWORD = "E2ePass123";
const KNOWN_OTP = "123456";
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const REQUEST_TIMEOUT_MS = 180_000;

type ApiResult = { status: number; body: any; data: any };

async function api(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<ApiResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? REQUEST_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const res = await fetch(`${API}${path}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed, data: parsed?.data };
  } finally {
    clearTimeout(timer);
  }
}

const num = (v: unknown): number => Number(v);
const round2 = (v: number): number => Math.round((v + Number.EPSILON) * 100) / 100;

function truthy(cond: unknown, label: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${label}`);
}
function eq(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) {
    throw new Error(
      `Assertion failed (${label}): expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}
function approx(actual: number, expected: number, label: string, eps = 0.011) {
  if (Number.isNaN(actual) || Math.abs(actual - expected) > eps) {
    throw new Error(`Assertion failed (${label}): expected ${expected}, got ${actual}`);
  }
}
function errMsg(res: ApiResult): string {
  return typeof res.body === "object" && res.body ? String(res.body.message ?? "") : String(res.body);
}
function expectStatus(res: ApiResult, status: number, label: string) {
  if (res.status !== status) {
    throw new Error(
      `Assertion failed (${label}): expected HTTP ${status}, got ${res.status} (${errMsg(res)})`,
    );
  }
}
function expect4xx(res: ApiResult, allowed: number[], label: string) {
  if (!allowed.includes(res.status)) {
    throw new Error(
      `Assertion failed (${label}): expected one of [${allowed.join(",")}], got ${res.status} (${errMsg(res)})`,
    );
  }
}
function includesAll(haystack: unknown[], needles: unknown[], label: string) {
  const missing = needles.filter((n) => !haystack.includes(n));
  if (missing.length) {
    throw new Error(
      `Assertion failed (${label}): missing ${JSON.stringify(missing)} in ${JSON.stringify(haystack)}`,
    );
  }
}
function excludesAll(haystack: unknown[], needles: unknown[], label: string) {
  const found = needles.filter((n) => haystack.includes(n));
  if (found.length) {
    throw new Error(
      `Assertion failed (${label}): unexpectedly found ${JSON.stringify(found)} in ${JSON.stringify(haystack)}`,
    );
  }
}
function parseDhakaDate(value: unknown): string {
  const ms = new Date(String(value)).getTime();
  if (Number.isNaN(ms)) throw new Error(`Invalid timestamp: ${String(value)}`);
  return new Date(ms + 6 * 3600 * 1000).toISOString().slice(0, 10);
}
/** Dhaka local date + HH:MM → ISO timestamp string with +06:00 offset. */
function dhakaIso(date: string, time: string): string {
  const t = time.length === 5 ? `${time}:00` : time;
  return `${date}T${t}+06:00`;
}

const results: Array<{ id: number; name: string; ok: boolean; error?: string }> = [];
async function scenario(id: number, name: string, fn: () => Promise<void>) {
  const started = Date.now();
  try {
    await fn();
    results.push({ id, name, ok: true });
    console.log(`PASS [${id}] ${name} (${Date.now() - started}ms)`);
  } catch (err) {
    const message = err instanceof Error ? err.stack ?? err.message : String(err);
    results.push({ id, name, ok: false, error: message });
    console.log(`FAIL [${id}] ${name}\n  ${message.split("\n").slice(0, 3).join("\n  ")}`);
  }
}

const testStart = new Date().toISOString();
const ctx: any = {
  userIds: [] as string[],
  employeeIds: [] as string[],
  orderIds: new Set<number>(),
  settingsBefore: null as any,
};

function registerUser(userId: string) {
  if (userId && !ctx.userIds.includes(userId)) ctx.userIds.push(userId);
}
function registerEmployee(employeeId: string, userId?: string) {
  if (employeeId && !ctx.employeeIds.includes(employeeId)) ctx.employeeIds.push(employeeId);
  if (userId) registerUser(userId);
}
function trackOrder(orderId: number) {
  ctx.orderIds.add(Number(orderId));
}

async function dbOne<T = any>(sql: string, params: unknown[] = []): Promise<T | undefined> {
  const { rows } = await query<T>(sql, params);
  return rows[0];
}

function em(key: string) {
  return `${EMAIL_PREFIX}.${key}@example.com`;
}

async function cleanup() {
  const errors: string[] = [];
  const q = async (label: string, sql: string, params: unknown[] = []) => {
    try {
      await query(sql, params);
    } catch (err) {
      errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  try {
    if (ctx.settingsBefore) {
      await q(
        "restore salesman performance settings",
        `UPDATE salesman_performance_settings
         SET onboarding_weight = $1, confirmation_weight = $2, followup_weight = $3,
             attendance_weight = $4, onboarding_target = $5, updated_by = $6, updated_at = $7
         WHERE id = 1`,
        [
          ctx.settingsBefore.onboarding_weight,
          ctx.settingsBefore.confirmation_weight,
          ctx.settingsBefore.followup_weight,
          ctx.settingsBefore.attendance_weight,
          ctx.settingsBefore.onboarding_target,
          ctx.settingsBefore.updated_by,
          ctx.settingsBefore.updated_at,
        ],
      );
    }

    const usersRes = await query<{ id: string }>(
      "SELECT id FROM users WHERE email LIKE $1",
      [`${EMAIL_PREFIX}.%`],
    );
    const userIds = Array.from(new Set<string>([...ctx.userIds, ...usersRes.rows.map((r) => r.id)]));
    const empRes = userIds.length
      ? await query<{ id: string }>(
          "SELECT id FROM employees WHERE user_id = ANY($1::uuid[])",
          [userIds],
        )
      : { rows: [] as Array<{ id: string }> };
    const empIds = Array.from(
      new Set<string>([...ctx.employeeIds, ...empRes.rows.map((r) => r.id)]),
    );

    if (userIds.length || empIds.length) {
      const uIds = userIds.length ? userIds : [ZERO_UUID];
      const eIds = empIds.length ? empIds : [ZERO_UUID];

      await q("delete test notifications", "DELETE FROM notifications WHERE user_id = ANY($1::uuid[])", [uIds]);

      const orderIds = new Set<number>(ctx.orderIds);
      const orderRes = await query<{ id: string }>(
        `SELECT id FROM orders
         WHERE user_id = ANY($1::uuid[])
            OR assigned_salesman_employee_id = ANY($2::uuid[])
            OR confirmed_by_employee_id = ANY($2::uuid[])
            OR confirmed_by_user_id = ANY($1::uuid[])
            OR assigned_by_user_id = ANY($1::uuid[])`,
        [uIds, eIds],
      );
      orderRes.rows.forEach((r) => orderIds.add(Number(r.id)));
      const oIds = orderIds.size ? Array.from(orderIds) : [0];

      await q("delete order status history", "DELETE FROM order_status_history WHERE order_id = ANY($1::bigint[])", [oIds]);
      await q("delete order assignment history", "DELETE FROM order_assignment_history WHERE order_id = ANY($1::bigint[])", [oIds]);
      await q("delete order items", "DELETE FROM order_items WHERE order_id = ANY($1::bigint[])", [oIds]);
      await q("delete payments", "DELETE FROM payments WHERE order_id = ANY($1::bigint[]) OR user_id = ANY($2::uuid[])", [oIds, uIds]);
      await q("delete orders", "DELETE FROM orders WHERE id = ANY($1::bigint[])", [oIds]);

      await q(
        "delete followups",
        `DELETE FROM salesman_followups
         WHERE salesman_employee_id = ANY($1::uuid[])
            OR customer_user_id = ANY($2::uuid[])
            OR created_by_user_id = ANY($2::uuid[])
            OR completed_by_user_id = ANY($2::uuid[])`,
        [eIds, uIds],
      );
      await q(
        "delete attributions",
        `DELETE FROM customer_attributions
         WHERE salesman_employee_id = ANY($1::uuid[])
            OR customer_user_id = ANY($2::uuid[])
            OR created_by_user_id = ANY($2::uuid[])`,
        [eIds, uIds],
      );
      await q("delete carts", "DELETE FROM carts WHERE user_id = ANY($1::uuid[])", [uIds]);
      await q(
        "delete attendance",
        "DELETE FROM attendance_records WHERE employee_id = ANY($1::uuid[]) OR created_by = ANY($2::uuid[])",
        [eIds, uIds],
      );
      await q(
        "delete schedules",
        "DELETE FROM employee_schedules WHERE employee_id = ANY($1::uuid[]) OR created_by = ANY($2::uuid[])",
        [eIds, uIds],
      );
      await q("delete salary revisions", "DELETE FROM employee_salary_revisions WHERE employee_id = ANY($1::uuid[])", [eIds]);
      await q("delete employee permissions", "DELETE FROM employee_permissions WHERE user_id = ANY($1::uuid[])", [uIds]);
      await q("delete employees", "DELETE FROM employees WHERE id = ANY($1::uuid[])", [eIds]);
      await q("delete shifts", "DELETE FROM shifts WHERE created_by = ANY($1::uuid[])", [uIds]);
      await q(
        "delete hrm audit logs",
        "DELETE FROM hrm_audit_logs WHERE actor_user_id = ANY($1::uuid[]) OR actor_employee_id = ANY($2::uuid[]) OR actor_email LIKE $3",
        [uIds, eIds, `${EMAIL_PREFIX}.%`],
      );
      await q("delete refresh tokens", "DELETE FROM refresh_tokens WHERE user_id = ANY($1::uuid[])", [uIds]);
      await q(
        "delete activity sessions",
        "DELETE FROM user_activity_sessions WHERE user_id = ANY($1::uuid[]) OR employee_id = ANY($2::uuid[])",
        [uIds, eIds],
      );
      await q(
        "delete email otps",
        "DELETE FROM email_otps WHERE user_id = ANY($1::uuid[]) OR lower(email) LIKE $2",
        [uIds, `${EMAIL_PREFIX}.%`],
      );
      await q("delete users", "DELETE FROM users WHERE id = ANY($1::uuid[])", [uIds]);
    }
  } catch (err) {
    errors.push(`cleanup unexpected: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (errors.length) {
    console.log("CLEANUP ERRORS:\n  " + errors.join("\n  "));
  } else {
    console.log("Cleanup completed with no errors.");
  }
}

/* ------------------------------ Shared helpers ------------------------------ */

async function login(email: string, password = PASSWORD) {
  const res = await api("POST", "/auth/login", { body: { email, password } });
  expectStatus(res, 200, `login ${email}`);
  truthy(res.data?.accessToken && res.data?.refreshToken, `login tokens ${email}`);
  return res.data;
}

function permMap(
  permissions: any[],
): Record<string, { view: boolean; create: boolean; update: boolean; delete: boolean }> {
  const out: Record<string, { view: boolean; create: boolean; update: boolean; delete: boolean }> = {};
  for (const p of permissions ?? []) {
    out[p.module_key] = {
      view: !!p.can_view,
      create: !!p.can_create,
      update: !!p.can_update,
      delete: !!p.can_delete,
    };
  }
  return out;
}

async function me(token: string) {
  const res = await api("GET", "/auth/me", { token });
  expectStatus(res, 200, "GET /auth/me");
  return res.data as any;
}

async function injectKnownRegisterOtp(email: string) {
  const user = await dbOne<{ id: string }>(
    "SELECT id FROM users WHERE lower(email) = lower($1)",
    [email],
  );
  if (!user) throw new Error(`injectKnownRegisterOtp: no user for ${email}`);
  await query(
    "UPDATE email_otps SET consumed_at = NOW() WHERE lower(email) = lower($1) AND purpose = 'register' AND consumed_at IS NULL",
    [email],
  );
  await query(
    `INSERT INTO email_otps (user_id, email, otp_hash, purpose, expires_at, attempts)
     VALUES ($1, LOWER($2), $3, 'register', NOW() + interval '15 minutes', 0)`,
    [user.id, email, sha256(KNOWN_OTP)],
  );
  return user.id;
}

async function verifyEmail(email: string) {
  const userId = await injectKnownRegisterOtp(email);
  registerUser(userId);
  const res = await api("POST", "/auth/verify-otp", {
    body: { email, otp: KNOWN_OTP, purpose: "register" },
  });
  expectStatus(res, 200, `verify ${email}`);
  eq(res.data?.verified, true, `verify verified flag ${email}`);
  return userId;
}

async function registerCustomer(email: string, fullName: string, referralCode?: string) {
  return api("POST", "/auth/register", {
    body: {
      full_name: fullName,
      email,
      password: PASSWORD,
      ...(referralCode ? { referral_code: referralCode } : {}),
    },
  });
}

async function expireOtpCooldown(email: string) {
  await query(
    "UPDATE email_otps SET created_at = NOW() - interval '1 day' WHERE lower(email) = lower($1)",
    [email],
  );
}

async function attributionOf(customerUserId: string) {
  return dbOne<any>("SELECT * FROM customer_attributions WHERE customer_user_id = $1", [
    customerUserId,
  ]);
}

async function addToCart(token: string, quantity = 1) {
  const res = await api("POST", "/cart/items", {
    token,
    body: { product_id: ctx.productId, quantity },
  });
  expectStatus(res, 200, "add to cart");
  return res.data?.cart;
}

async function cartItemCount(token: string) {
  const res = await api("GET", "/cart", { token });
  expectStatus(res, 200, "get cart");
  return ((res.data?.cart?.items ?? []) as any[]).length;
}

async function checkout(token: string, paymentMethodId: number, extra: Record<string, unknown> = {}) {
  return api("POST", "/orders/checkout", {
    token,
    body: {
      payment_method_id: paymentMethodId,
      shipping_address: "House 12, Road 5, Dhanmondi",
      shipping_city: "Dhaka",
      shipping_state: "Dhaka",
      shipping_zip: "1209",
      shipping_country: "Bangladesh",
      customer_phone: "+8801712345678",
      ...extra,
    },
  });
}

async function confirmOrder(token: string, orderId: number, note = "") {
  return api("POST", `/orders/admin/${orderId}/confirm`, { token, body: { note } });
}
async function assignOrder(
  token: string,
  orderId: number,
  salesmanEmployeeId: string | null,
  note = "",
) {
  return api("PATCH", `/orders/admin/${orderId}/assign`, {
    token,
    body: { salesman_employee_id: salesmanEmployeeId, note },
  });
}
async function updateOrderStatus(token: string, orderId: number, status: string, note = "") {
  return api("PATCH", `/orders/admin/${orderId}/status`, { token, body: { status, note } });
}
async function getOrder(token: string, idOrNumber: number | string) {
  return api("GET", `/orders/${idOrNumber}`, { token });
}
async function listOrders(token: string, queryString = "") {
  return api("GET", `/orders/admin${queryString ? `?${queryString}` : ""}`, { token });
}
function orderIdList(res: ApiResult): number[] {
  expectStatus(res, 200, "orders list");
  return (res.data?.orders ?? []).map((o: any) => Number(o.id));
}

async function main() {
  const health = await api("GET", "/health");
  expectStatus(health, 200, "health");
  truthy(health.body?.success, "health success");

  ctx.settingsBefore =
    (await query("SELECT * FROM salesman_performance_settings WHERE id = 1 LIMIT 1")).rows[0] ??
    null;
  truthy(ctx.settingsBefore, "salesman_performance_settings singleton exists");

  const today = todayDhaka();
  const tomorrow = addDays(today, 1);
  const day1 = addDays(today, -2);
  const day2 = addDays(today, -1);
  const periodFrom = addDays(today, -3);
  const periodTo = tomorrow;
  const periodQ = `from=${periodFrom}&to=${periodTo}`;
  Object.assign(ctx, { today, tomorrow, day1, day2, periodFrom, periodTo, periodQ });

  /* ------------------------- Live catalogue lookups ------------------------ */
  const product = await dbOne<{ id: string; price: string; discount_price: string | null }>(
    `SELECT id, price, discount_price FROM products
     WHERE lower(status) = 'enable' AND (stock_quantity IS NULL OR stock_quantity > 10)
     ORDER BY id LIMIT 1`,
  );
  truthy(product, "enabled product with stock exists");
  ctx.productId = Number(product!.id);
  const methods = (
    await query<{ id: string; code: string }>(
      "SELECT id, code FROM payment_methods WHERE enable = TRUE",
    )
  ).rows;
  const cod = methods.find((m) => m.code.toLowerCase() === "cod");
  const stripe = methods.find((m) => m.code.toLowerCase() === "stripe");
  truthy(cod && stripe, "cod & stripe payment methods enabled");
  ctx.codId = Number(cod!.id);
  ctx.stripeId = Number(stripe!.id);

  /* --------------------------- Admin + employees --------------------------- */
  const adminEmail = em("admin");
  const adminUser = await UserModel.create({
    fullName: `E2E Sales Admin ${RUN_ID}`,
    email: adminEmail,
    passwordHash: await hashPassword(PASSWORD),
    role: "admin",
  });
  await UserModel.markVerified(adminUser.id);
  registerUser(adminUser.id);
  const adminLogin = await login(adminEmail);
  ctx.admin = { token: adminLogin.accessToken, userId: adminUser.id, email: adminEmail };
  const adminToken: string = ctx.admin.token;

  const createEmp = async (key: string, fullName: string) => {
    const res = await api("POST", "/hrm/employees", {
      token: adminToken,
      body: {
        full_name: fullName,
        email: em(key),
        password: PASSWORD,
        employee_code: `E2E-${RUN_ID}-${key.toUpperCase()}`.slice(0, 50),
        department: "Sales",
        designation: "Sales Executive",
        basic_salary: 30000,
        house_rent_allowance: 12000,
        medical_allowance: 3000,
        transport_allowance: 3000,
        other_allowances: 0,
        joined_at: "2026-01-01",
        currency: "BDT",
        employment_type: "full_time",
        work_location: "Dhaka HQ",
      },
    });
    expectStatus(res, 201, `create employee ${key}`);
    registerEmployee(res.data.employee.id, res.data.employee.user_id);
    return res.data.employee as { id: string; user_id: string };
  };
  const empA = await createEmp("a", `E2E Salesman A ${RUN_ID}`);
  const empB = await createEmp("b", `E2E Salesman B ${RUN_ID}`);
  const empC = await createEmp("c", `E2E Employee C ${RUN_ID}`);
  Object.assign(ctx, { empA, empB, empC });

  const putPerms = async (employeeId: string, permissions: any[], label: string) => {
    const res = await api("PUT", `/hrm/employees/${employeeId}/permissions`, {
      token: adminToken,
      body: { permissions },
    });
    expectStatus(res, 200, `replace permissions ${label}`);
    return res.data;
  };
  // Pre-existing employee permissions (must survive Salesman assignment/removal):
  //  - A already has orders.view (assignment adds update; removal must keep orders).
  //  - B has products.view + categories.view (assignment adds orders; removal must revoke orders).
  //  - C is a non-salesman employee with products.view only.
  await putPerms(
    empA.id,
    [{ module_key: "orders", can_view: true, can_create: false, can_update: false, can_delete: false }],
    "A (pre-existing orders.view)",
  );
  await putPerms(
    empB.id,
    [
      { module_key: "products", can_view: true, can_create: false, can_update: false, can_delete: false },
      { module_key: "categories", can_view: true, can_create: false, can_update: false, can_delete: false },
    ],
    "B (pre-existing products+categories view)",
  );
  await putPerms(
    empC.id,
    [{ module_key: "products", can_view: true, can_create: false, can_update: false, can_delete: false }],
    "C (pre-existing products view)",
  );

  /* ----------------------- Designate Salesmen A & B ------------------------ */
  const assignA = await api("POST", `/admin/salesmen/${empA.id}/assign`, { token: adminToken });
  expectStatus(assignA, 200, "assign A as salesman");
  const assignB = await api("POST", `/admin/salesmen/${empB.id}/assign`, { token: adminToken });
  expectStatus(assignB, 200, "assign B as salesman");
  ctx.codeA = assignA.data?.referral_code as string;
  ctx.codeB = assignB.data?.referral_code as string;

  const loginA = await login(em("a"));
  const loginB = await login(em("b"));
  const loginC = await login(em("c"));
  ctx.a = { token: loginA.accessToken, userId: loginA.user.id, permissions: loginA.permissions };
  ctx.b = { token: loginB.accessToken, userId: loginB.user.id, permissions: loginB.permissions };
  ctx.c = { token: loginC.accessToken, userId: loginC.user.id, permissions: loginC.permissions };
  const tokenA: string = ctx.a.token;
  const tokenB: string = ctx.b.token;
  const tokenC: string = ctx.c.token;

  /* -------------------- HRM shift / schedules / attendance ------------------ */
  const shiftRes = await api("POST", "/hrm/shifts", {
    token: adminToken,
    body: {
      name: `E2E Sales Shift ${RUN_ID}`,
      start_time: "09:00",
      end_time: "17:00",
      crosses_midnight: false,
      break_minutes: 60,
      grace_late_minutes: 5,
      grace_early_minutes: 5,
    },
  });
  expectStatus(shiftRes, 201, "create shift");
  ctx.shiftId = shiftRes.data.shift.id;
  for (const workDate of [day1, day2]) {
    const sched = await api("POST", "/hrm/schedules", {
      token: adminToken,
      body: { employee_id: empA.id, shift_id: ctx.shiftId, work_date: workDate },
    });
    expectStatus(sched, 201, `schedule A on ${workDate}`);
  }
  const attLate = await api("POST", "/hrm/attendance", {
    token: adminToken,
    body: {
      employee_id: empA.id,
      work_date: day1,
      clock_in_at: dhakaIso(day1, "09:20"),
      clock_out_at: dhakaIso(day1, "17:15"),
      status: "late",
      note: "E2E late arrival",
    },
  });
  expectStatus(attLate, 201, "attendance A day1 late");
  const attAbsent = await api("POST", "/hrm/attendance", {
    token: adminToken,
    body: {
      employee_id: empA.id,
      work_date: day2,
      clock_in_at: dhakaIso(day2, "09:00"),
      status: "absent",
      note: "E2E absent",
    },
  });
  expectStatus(attAbsent, 201, "attendance A day2 absent");

  // __SCENARIOS__
}

main()
  .catch((err) => {
    console.error("Fatal E2E error:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanup().catch((err) => console.error("Cleanup fatal:", err));
    await pool.end().catch(() => undefined);
  });

