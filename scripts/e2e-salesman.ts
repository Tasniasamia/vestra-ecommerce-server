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

async function apiData(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<any> {
  const res = await api(method, path, opts);
  expectStatus(res, 200, `${method} ${path}`);
  return res.data;
}

async function loginCustomer(email: string) {
  const data = await login(email);
  return { token: data.accessToken as string, userId: data.user.id as string };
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
     WHERE lower(status) = 'enable' AND (stock_quantity IS NULL OR stock_quantity > 50)
     ORDER BY (stock_quantity IS NULL) DESC, stock_quantity DESC NULLS LAST, id
     LIMIT 1`,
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
  // Future schedule pre-generation is disabled; for this historical attendance
  // check, seed equivalent legacy snapshot-less roster rows for the two past
  // dates directly (the post-day job is not involved in this test).
  for (const workDate of [day1, day2]) {
    await query(
      `INSERT INTO employee_schedules
         (employee_id, shift_id, work_date, scheduled_start, scheduled_end, status)
       VALUES ($1, $2, $3::date, $4, $5, 'assigned')`,
      [empA.id, ctx.shiftId, workDate, dhakaIso(workDate, "09:00"), dhakaIso(workDate, "17:00")],
    );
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

  /* --------------------------- Test-local helpers --------------------------- */
  const myPerf = async (token: string, qs: string = ctx.periodQ) => {
    const res = await api("GET", `/salesman/performance?${qs}`, { token });
    expectStatus(res, 200, "GET /salesman/performance");
    return res.data as any;
  };
  const myCustomers = async (token: string, qs = "") => {
    const res = await api("GET", `/salesman/customers${qs ? `?${qs}` : ""}`, { token });
    expectStatus(res, 200, "GET /salesman/customers");
    return res.data.customers as any[];
  };
  const adminDetail = async (id: string, qs: string = ctx.periodQ) =>
    apiData("GET", `/admin/salesmen/${id}?${qs}`, { token: adminToken });

  /* ================================ Scenarios ================================ */

  await scenario(
    1,
    "Designation preserves existing permissions and grants only Salesman + Orders",
    async () => {
      const permsA = permMap((await me(tokenA)).permissions);
      eq(permsA.salesman?.view, true, "A salesman.view");
      eq(permsA.salesman?.create, true, "A salesman.create");
      eq(permsA.salesman?.update, true, "A salesman.update");
      eq(permsA.salesman?.delete, false, "A salesman.delete");
      eq(permsA.orders?.view, true, "A orders.view");
      eq(permsA.orders?.update, true, "A orders.update");
      eq(permsA.orders?.create, false, "A orders.create stays false");
      eq(permsA.orders?.delete, false, "A orders.delete stays false");
      const meA = await me(tokenA);
      eq(meA.employee?.is_salesman, true, "A employee.is_salesman");
      eq(meA.user.role, "employee", "A role remains employee");

      const permsB = permMap((await me(tokenB)).permissions);
      eq(permsB.products?.view, true, "B products.view preserved");
      eq(permsB.categories?.view, true, "B categories.view preserved");
      eq(permsB.products?.update, false, "B products.update remains false");
      eq(permsB.salesman?.view, true, "B salesman.view");
      eq(permsB.orders?.view, true, "B orders.view granted");
      eq(permsB.orders?.update, true, "B orders.update granted");
      eq(permsB.orders?.create, false, "B orders.create false");
      eq((await me(tokenB)).employee?.is_salesman, true, "B is_salesman");

      const permsC = permMap((await me(tokenC)).permissions);
      eq(permsC.products?.view, true, "C products.view");
      eq(permsC.salesman, undefined, "C has no salesman module");
      eq(permsC.orders, undefined, "C has no orders module");
      eq((await me(tokenC)).employee?.is_salesman, false, "C is not salesman");

      truthy(/^SLS-[0-9A-F]{8}$/.test(ctx.codeA), `codeA format (${ctx.codeA})`);
      truthy(/^SLS-[0-9A-F]{8}$/.test(ctx.codeB), `codeB format (${ctx.codeB})`);
      truthy(ctx.codeA !== ctx.codeB, "referral codes are unique");

      // Re-assigning is idempotent and keeps the same referral code.
      const again = await api("POST", `/admin/salesmen/${empA.id}/assign`, {
        token: adminToken,
      });
      expectStatus(again, 200, "re-assign A");
      eq(again.data.referral_code, ctx.codeA, "re-assign keeps referral code");
      eq(again.data.profile.is_salesman, true, "re-assign is_salesman true");

      const dbB = await dbOne<any>(
        "SELECT salesman_orders_access_granted FROM employees WHERE id=$1",
        [empB.id],
      );
      eq(dbB.salesman_orders_access_granted, true, "B orders row flagged as assignment-granted");
      const dbA = await dbOne<any>(
        "SELECT salesman_orders_access_granted, salesman_orders_update_access_granted FROM employees WHERE id=$1",
        [empA.id],
      );
      eq(dbA.salesman_orders_access_granted, false, "A pre-existing orders row not flagged for deletion");
      eq(dbA.salesman_orders_update_access_granted, true, "A update-grant tracked for reverting");
    },
  );

  await scenario(2, "Salesman workspace identity and role boundaries", async () => {
    const meRes = await api("GET", "/salesman/me", { token: tokenA });
    expectStatus(meRes, 200, "GET /salesman/me A");
    eq(meRes.data.profile.id, empA.id, "me profile id");
    eq(meRes.data.profile.is_salesman, true, "me is_salesman");
    eq(meRes.data.referral_code, ctx.codeA, "me referral code");
    eq(
      meRes.data.referral_link_path,
      `/register?ref=${encodeURIComponent(ctx.codeA)}`,
      "me referral link path",
    );

    const meB = await api("GET", "/salesman/me", { token: tokenB });
    expectStatus(meB, 200, "GET /salesman/me B");
    eq(meB.data.referral_code, ctx.codeB, "B referral code");

    expectStatus(await api("GET", "/salesman/me", { token: tokenC }), 403, "C denied salesman workspace");
    expectStatus(await api("GET", "/salesman/me", { token: adminToken }), 403, "admin denied salesman workspace");
    expectStatus(await api("GET", "/salesman/me"), 401, "anonymous denied salesman workspace");

    for (const path of [
      "/salesman/dashboard",
      "/salesman/performance",
      "/salesman/customers",
      "/salesman/followups",
    ]) {
      expectStatus(await api("GET", `${path}?${ctx.periodQ}`, { token: tokenC }), 403, `C denied ${path}`);
      expectStatus(await api("GET", `${path}?${ctx.periodQ}`, { token: adminToken }), 403, `admin denied ${path}`);
    }

    const adminPaths: Array<[string, string]> = [
      ["GET", "/admin/salesmen"],
      ["GET", "/admin/salesmen/candidates"],
      ["GET", "/admin/salesmen/directory"],
      ["GET", "/admin/salesmen/leaderboard"],
      ["GET", "/admin/salesmen/performance-settings"],
      ["GET", `/admin/salesmen/${empA.id}`],
      ["GET", `/admin/salesmen/${empA.id}/orders`],
      ["GET", "/admin/salesmen/customers"],
      ["GET", "/admin/salesmen/followups"],
    ];
    for (const [method, path] of adminPaths) {
      expectStatus(await api(method, path, { token: tokenA }), 403, `A denied ${method} ${path}`);
    }
    expectStatus(
      await api("PUT", "/admin/salesmen/performance-settings", {
        token: tokenA,
        body: {
          onboarding_weight: 0.25,
          confirmation_weight: 0.25,
          followup_weight: 0.25,
          attendance_weight: 0.25,
          onboarding_target: 5,
        },
      }),
      403,
      "A denied PUT settings",
    );
    expectStatus(await api("POST", `/admin/salesmen/${empC.id}/assign`, { token: tokenA }), 403, "A denied assign");
    expectStatus(await api("DELETE", `/admin/salesmen/${empB.id}`, { token: tokenA }), 403, "A denied remove");
    expectStatus(await api("GET", "/admin/salesmen"), 401, "anonymous denied admin salesmen");
  });

  await scenario(
    3,
    "Referral registration, verification-gated attribution and existing-account guards",
    async () => {
      const badEmail = em("cust.badcode");
      const bad = await registerCustomer(badEmail, "E2E Bad Code", "SLS-NOPE0000");
      expectStatus(bad, 400, "register with invalid referral code");
      eq(
        await dbOne("SELECT id FROM users WHERE lower(email)=lower($1)", [badEmail]),
        undefined,
        "invalid referral code creates no user",
      );

      // New registration through the referral link (case-insensitive code) is pending until OTP verification.
      const refEmail = em("cust.ref.a");
      const refReg = await registerCustomer(refEmail, `E2E Ref A ${RUN_ID}`, ctx.codeA.toLowerCase());
      expectStatus(refReg, 201, "register referral customer");
      eq(refReg.data.referral_applied, true, "referral_applied true");
      const refUser = await dbOne<{ id: string; is_verified: boolean }>(
        "SELECT id, is_verified FROM users WHERE lower(email)=lower($1)",
        [refEmail],
      );
      truthy(refUser, "referral user created");
      registerUser(refUser!.id);
      ctx.custRefA = { email: refEmail, userId: refUser!.id, fullName: `E2E Ref A ${RUN_ID}` };
      eq(refUser!.is_verified, false, "referral user starts unverified");
      let attr = await attributionOf(refUser!.id);
      truthy(attr, "pending attribution exists");
      eq(attr.attribution_method, "referral_link", "attribution method referral_link");
      eq(attr.salesman_employee_id, empA.id, "attributed to A");
      eq(attr.referral_code, ctx.codeA, "canonical referral code stored");
      eq(attr.verified_at, null, "attribution not verified yet");
      eq(attr.created_by_user_id, null, "self-registration has no creating user");

      let perfA = await myPerf(tokenA);
      eq(perfA.onboarding.new_customers, 0, "unverified referral not counted");
      eq(perfA.onboarding.total_attributed_customers, 0, "unverified not in verified total");
      let customersA = await myCustomers(tokenA);
      const pendingRow = customersA.find((c) => c.customer_user_id === refUser!.id);
      truthy(pendingRow, "pending attribution visible to salesman");
      eq(pendingRow.verified_at, null, "customer row pending");
      eq(pendingRow.customer_is_verified, false, "customer user unverified");

      await verifyEmail(refEmail);
      attr = await attributionOf(refUser!.id);
      truthy(attr.verified_at, "attribution verified_at set after OTP");
      perfA = await myPerf(tokenA);
      eq(perfA.onboarding.new_customers, 1, "verified referral counted once");
      eq(perfA.onboarding.by_method.referral_link, 1, "by_method referral_link");
      eq(perfA.onboarding.by_method.assisted_registration, 0, "by_method assisted 0");
      eq(perfA.onboarding.total_attributed_customers, 1, "total verified 1");
      const target0 = perfA.onboarding.target;
      approx(
        perfA.onboarding.score,
        Math.min(100, round2((1 / target0) * 100)),
        "onboarding score 1/target",
      );
      customersA = await myCustomers(tokenA);
      eq(
        customersA.find((c) => c.customer_user_id === refUser!.id)?.customer_is_verified,
        true,
        "customer verified in list",
      );

      // Existing verified account: resubmitting the form with a referral code must not re-attribute.
      const exVerEmail = em("cust.existing.verified");
      expectStatus(
        await registerCustomer(exVerEmail, "E2E Existing Verified"),
        201,
        "register existing-verified fixture",
      );
      const exVerId = await verifyEmail(exVerEmail);
      ctx.custExistingVerified = { email: exVerEmail, userId: exVerId };
      const dup = await registerCustomer(exVerEmail, "E2E Existing Verified Again", ctx.codeB);
      expectStatus(dup, 409, "existing verified email rejected even with referral code");
      eq(await attributionOf(exVerId), undefined, "existing verified never attributed");
      eq((await myPerf(tokenB)).onboarding.new_customers, 0, "B not credited for existing verified customer");

      // Existing unverified account: re-registering with a referral code must not attribute either.
      const exUnvEmail = em("cust.existing.unverified");
      expectStatus(
        await registerCustomer(exUnvEmail, "E2E Existing Unverified"),
        201,
        "register existing-unverified fixture",
      );
      const exUnv = await dbOne<{ id: string }>(
        "SELECT id FROM users WHERE lower(email)=lower($1)",
        [exUnvEmail],
      );
      truthy(exUnv, "existing unverified user exists");
      registerUser(exUnv!.id);
      ctx.custExistingUnverified = { email: exUnvEmail, userId: exUnv!.id };
      await expireOtpCooldown(exUnvEmail);
      const rereg = await registerCustomer(exUnvEmail, "E2E Existing Unverified", ctx.codeB);
      expectStatus(rereg, 201, "re-register existing unverified");
      eq(rereg.data.referral_applied, false, "referral not applied to existing unverified account");
      eq(await attributionOf(exUnv!.id), undefined, "existing unverified not attributed");
      await verifyEmail(exUnvEmail);
      eq(await attributionOf(exUnv!.id), undefined, "still not attributed after verification");
      eq((await myPerf(tokenB)).onboarding.new_customers, 0, "B not credited for existing unverified customer");
    },
  );

  await scenario(
    4,
    "Assisted registration attribution stays verification-gated and duplicate-safe",
    async () => {
      const assistEmail = em("cust.assist.a");
      const assist = await api("POST", "/salesman/customers/assisted", {
        token: tokenA,
        body: {
          full_name: `E2E Assisted A ${RUN_ID}`,
          email: assistEmail,
          password: PASSWORD,
          phone: "+8801812345678",
        },
      });
      expectStatus(assist, 201, "assisted register by A");
      eq(assist.data.attribution.verified, false, "assisted attribution pending");
      eq(assist.data.attribution.verification_required, true, "verification required");
      eq(assist.data.attribution.attribution_method, "assisted_registration", "assisted method");
      eq(assist.data.attribution.salesman_employee_id, empA.id, "assisted salesman A");
      const assistId = assist.data.user.id as string;
      registerUser(assistId);
      ctx.custAssistA = { email: assistEmail, userId: assistId };
      let attr = await attributionOf(assistId);
      truthy(attr && attr.verified_at === null, "assisted attribution pending in DB");
      eq(attr.created_by_user_id, ctx.a.userId, "created_by records salesman user");

      expectStatus(
        await api("POST", "/salesman/customers/assisted", {
          token: tokenB,
          body: { full_name: "Dup Unverified", email: assistEmail, password: PASSWORD },
        }),
        409,
        "assisted duplicate unverified email rejected",
      );
      expectStatus(
        await api("POST", "/salesman/customers/assisted", {
          token: tokenB,
          body: { full_name: "Dup Verified", email: ctx.custExistingVerified.email, password: PASSWORD },
        }),
        409,
        "assisted existing verified email rejected",
      );
      expectStatus(
        await api("POST", "/salesman/customers/assisted", {
          token: tokenA,
          body: { full_name: "Weak Password", email: em("cust.weak"), password: "short" },
        }),
        400,
        "assisted weak password rejected",
      );
      expectStatus(
        await api("POST", "/salesman/customers/assisted", {
          token: tokenC,
          body: { full_name: "No Perm", email: em("cust.c"), password: PASSWORD },
        }),
        403,
        "non-salesman C cannot assisted-register",
      );

      let perfA = await myPerf(tokenA);
      eq(perfA.onboarding.new_customers, 1, "assisted not counted before verification");
      let customersA = await myCustomers(tokenA);
      truthy(
        customersA.find((c) => c.customer_user_id === assistId && c.verified_at === null),
        "assisted pending shown to A",
      );

      await verifyEmail(assistEmail);
      attr = await attributionOf(assistId);
      truthy(attr.verified_at, "assisted attribution verified after OTP");
      perfA = await myPerf(tokenA);
      eq(perfA.onboarding.new_customers, 2, "referral + assisted counted");
      eq(perfA.onboarding.by_method.referral_link, 1, "A referral count");
      eq(perfA.onboarding.by_method.assisted_registration, 1, "A assisted count");
      eq(perfA.onboarding.total_attributed_customers, 2, "A total attributed 2");
      approx(
        perfA.onboarding.score,
        Math.min(100, round2((2 / perfA.onboarding.target) * 100)),
        "A onboarding score 2/target",
      );

      // B's referral onboarding through the public link.
      const bEmail = em("cust.b");
      const bReg = await registerCustomer(bEmail, `E2E Cust B ${RUN_ID}`, ctx.codeB);
      expectStatus(bReg, 201, "register B referral customer");
      eq(bReg.data.referral_applied, true, "B referral applied");
      const bUserId = await verifyEmail(bEmail);
      ctx.custB = { email: bEmail, userId: bUserId, fullName: `E2E Cust B ${RUN_ID}` };
      const attrB = await attributionOf(bUserId);
      truthy(attrB && attrB.verified_at, "B customer attribution verified");
      eq(attrB.salesman_employee_id, empB.id, "B customer attributed to B");
      eq(attrB.attribution_method, "referral_link", "B method referral_link");
      const perfB0 = await myPerf(tokenB);
      eq(perfB0.onboarding.new_customers, 1, "B onboarding count 1");
      eq(perfB0.onboarding.total_attributed_customers, 1, "B total attributed 1");

      // Pending attribution for A that stays unverified (never counted, visible as pending only).
      const pendingEmail = em("cust.pending.a");
      const pendingReg = await registerCustomer(pendingEmail, `E2E Pending A ${RUN_ID}`, ctx.codeA);
      expectStatus(pendingReg, 201, "register unverified pending referral for A");
      eq(pendingReg.data.referral_applied, true, "pending referral applied at registration");
      const pendingUser = await dbOne<{ id: string }>(
        "SELECT id FROM users WHERE lower(email)=lower($1)",
        [pendingEmail],
      );
      truthy(pendingUser, "pending user exists");
      registerUser(pendingUser!.id);
      ctx.custPendingA = { email: pendingEmail, userId: pendingUser!.id };
      eq((await attributionOf(pendingUser!.id))?.verified_at, null, "pending attribution unverified");
      eq((await myPerf(tokenA)).onboarding.new_customers, 2, "unverified pending referral not counted");
      customersA = await myCustomers(tokenA);
      eq(customersA.length, 3, "A sees 2 verified + 1 pending");
      eq(customersA.filter((c) => c.verified_at === null).length, 1, "one pending row");
    },
  );

  await scenario(5, "Every new order starts Pending; online payment success never confirms", async () => {
    ctx.custRefLogin = await loginCustomer(ctx.custRefA.email);
    ctx.custBLogin = await loginCustomer(ctx.custB.email);
    const custToken = ctx.custRefLogin.token;

    // COD order.
    await addToCart(custToken);
    eq(await cartItemCount(custToken), 1, "cart has item");
    const codCheckout = await checkout(custToken, ctx.codId);
    expectStatus(codCheckout, 201, "COD checkout");
    const codOrder = codCheckout.data.order;
    ctx.orderCod = Number(codOrder.id);
    trackOrder(ctx.orderCod);
    eq(codOrder.status, "pending", "COD order starts pending");
    eq(codOrder.payment_status, "pending", "COD payment pending");
    eq(codOrder.payment_method_code, "cod", "COD method code");
    eq(codOrder.confirmed_at, null, "COD confirmed_at null");
    eq(codCheckout.data.payment.mode, "cod", "COD payment mode");
    eq(codCheckout.data.payment.status, "pending", "COD payment status pending");
    eq(codCheckout.data.payment.redirect_url, null, "COD has no redirect");
    const dbCod = await dbOne<any>("SELECT status, payment_status FROM orders WHERE id=$1", [ctx.orderCod]);
    eq(dbCod.status, "pending", "COD DB status pending");
    eq(dbCod.payment_status, "pending", "COD DB payment pending");
    eq(await cartItemCount(custToken), 0, "cart cleared after COD checkout");

    // Online (Stripe) order: gateway session created, but the order stays Pending.
    await addToCart(custToken);
    const stripeCheckout = await checkout(custToken, ctx.stripeId);
    expectStatus(stripeCheckout, 201, "Stripe checkout");
    const stripeOrder = stripeCheckout.data.order;
    ctx.orderStripe = Number(stripeOrder.id);
    trackOrder(ctx.orderStripe);
    eq(stripeOrder.status, "pending", "online order starts pending");
    eq(stripeOrder.payment_status, "pending", "online payment pending initially");
    eq(stripeOrder.payment_method_code, "stripe", "stripe method code");
    truthy(stripeCheckout.data.payment.redirect_url, "stripe redirect_url returned");
    truthy(stripeCheckout.data.payment.checkout_url, "stripe checkout_url returned");
    const dbStripeBefore = await dbOne<any>(
      "SELECT status, payment_status, confirmed_at FROM orders WHERE id=$1",
      [ctx.orderStripe],
    );
    eq(dbStripeBefore.status, "pending", "online DB pending before payment");
    eq(dbStripeBefore.payment_status, "pending", "online DB payment pending before payment");

    // Payment succeeds, order remains Pending and unassigned.
    const pay = await api("POST", "/orders/confirm-payment", {
      token: custToken,
      body: { order_number: stripeOrder.order_number, transaction_id: "TXN-E2E-ONLINE-1" },
    });
    expectStatus(pay, 200, "confirm online payment");
    eq(pay.data.order.payment_status, "success", "online payment success");
    eq(pay.data.order.status, "pending", "paid online order stays Pending");
    eq(pay.data.order.confirmed_at, null, "paid online order unconfirmed");
    const dbStripeAfter = await dbOne<any>(
      "SELECT status, payment_status, paid_at, confirmed_at, assigned_salesman_employee_id FROM orders WHERE id=$1",
      [ctx.orderStripe],
    );
    eq(dbStripeAfter.status, "pending", "DB still pending after payment success");
    eq(dbStripeAfter.payment_status, "success", "DB payment success");
    truthy(dbStripeAfter.paid_at, "paid_at recorded");
    eq(dbStripeAfter.confirmed_at, null, "no confirmation timestamp on payment");
    eq(dbStripeAfter.assigned_salesman_employee_id, null, "paid order not auto-assigned");

    // COD cannot be marked paid through the online confirmation endpoint.
    const codPay = await api("POST", "/orders/confirm-payment", {
      token: custToken,
      body: { order_number: codOrder.order_number },
    });
    expectStatus(codPay, 400, "confirm-payment rejected for COD");

    const makeCod = async (token: string, key: string) => {
      await addToCart(token);
      const res = await checkout(token, ctx.codId);
      expectStatus(res, 201, `checkout fixture ${key}`);
      const id = Number(res.data.order.id);
      trackOrder(id);
      eq(res.data.order.status, "pending", `${key} starts pending`);
      return id;
    };
    ctx.orderQueueA = await makeCod(custToken, "queueA");
    ctx.orderQueueB = await makeCod(ctx.custBLogin.token, "queueB");
    ctx.orderAssignB = await makeCod(ctx.custBLogin.token, "assignB");
    ctx.orderCancelB = await makeCod(ctx.custBLogin.token, "cancelB");

    // Stripe order left unpaid for payment-gate checks later.
    await addToCart(ctx.custBLogin.token);
    const unpaid = await checkout(ctx.custBLogin.token, ctx.stripeId);
    expectStatus(unpaid, 201, "unpaid stripe checkout");
    ctx.orderUnpaidStripe = Number(unpaid.data.order.id);
    trackOrder(ctx.orderUnpaidStripe);
    eq(unpaid.data.order.status, "pending", "unpaid stripe order pending");
    eq(unpaid.data.order.payment_status, "pending", "unpaid stripe payment pending");
  });

  await scenario(6, "Order visibility scoping, unassigned queue and confirmation authorization", async () => {
    let r = await assignOrder(adminToken, ctx.orderCod, empA.id, "Assign COD to A");
    expectStatus(r, 200, "assign orderCod to A");
    eq(r.data.order.assigned_salesman_employee_id, empA.id, "orderCod assigned A");
    truthy(r.data.order.assigned_at, "assigned_at set");
    r = await assignOrder(adminToken, ctx.orderAssignB, empB.id, "Assign orderAssignB to B");
    expectStatus(r, 200, "assign orderAssignB to B");
    r = await assignOrder(adminToken, ctx.orderCancelB, empB.id, "Assign cancel fixture to B");
    expectStatus(r, 200, "assign orderCancelB to B");

    const listA = orderIdList(await listOrders(tokenA, "limit=100"));
    includesAll(
      listA,
      [ctx.orderCod, ctx.orderStripe, ctx.orderQueueA, ctx.orderQueueB],
      "A list includes own + queue",
    );
    excludesAll(listA, [ctx.orderAssignB, ctx.orderCancelB], "A list excludes B-assigned orders");

    const listB = orderIdList(await listOrders(tokenB, "limit=100"));
    includesAll(
      listB,
      [ctx.orderAssignB, ctx.orderCancelB, ctx.orderQueueA, ctx.orderQueueB, ctx.orderStripe],
      "B list includes own + queue",
    );
    excludesAll(listB, [ctx.orderCod], "B list excludes A-assigned order");

    expectStatus(await listOrders(tokenC, "limit=100"), 403, "C without orders.view denied list");
    expectStatus(await listOrders(ctx.custRefLogin.token), 403, "customer denied staff list");
    expectStatus(await listOrders("bad-token"), 401, "invalid token denied list");

    expectStatus(await getOrder(tokenA, ctx.orderAssignB), 404, "A cannot read B-assigned order");
    expectStatus(await getOrder(tokenB, ctx.orderCod), 404, "B cannot read A-assigned order");
    expectStatus(await getOrder(tokenC, ctx.orderCod), 404, "C cannot read order");
    expectStatus(
      await getOrder(ctx.custRefLogin.token, ctx.orderAssignB),
      404,
      "customer cannot read another customer's order",
    );
    expectStatus(await getOrder(tokenA, ctx.orderQueueA), 200, "A can read unassigned queue order");
    expectStatus(await getOrder(ctx.custRefLogin.token, ctx.orderCod), 200, "customer reads own order");

    expectStatus(await confirmOrder(tokenB, ctx.orderCod, "B tries A's order"), 403, "B cannot confirm A-assigned order");
    expectStatus(await confirmOrder(tokenC, ctx.orderCod), 403, "C without permission cannot confirm");
    expectStatus(await confirmOrder(ctx.custRefLogin.token, ctx.orderCod), 403, "customer cannot confirm");

    const conf = await confirmOrder(tokenA, ctx.orderCod, "Confirmed by A");
    expectStatus(conf, 200, "A confirms assigned order");
    const confirmed = conf.data.order;
    eq(confirmed.status, "confirmed", "orderCod confirmed");
    eq(confirmed.assigned_salesman_employee_id, empA.id, "assignment kept on confirm");
    eq(confirmed.confirmed_by_employee_id, empA.id, "confirmed_by employee A");
    eq(confirmed.confirmed_by_user_id, ctx.a.userId, "confirmed_by user A");
    truthy(confirmed.confirmed_at, "confirmed_at set");

    expectStatus(await confirmOrder(tokenA, ctx.orderCod), 409, "duplicate confirm by A rejected");
    expectStatus(await confirmOrder(adminToken, ctx.orderCod), 409, "duplicate confirm by admin rejected");

    const hist = await getOrder(tokenA, ctx.orderCod);
    expectStatus(hist, 200, "get confirmed order");
    const statusHist = hist.data.status_history as any[];
    const confirmMoves = statusHist.filter((h) => h.from_status === "pending" && h.to_status === "confirmed");
    eq(confirmMoves.length, 1, "single pending->confirmed history row");
    eq(confirmMoves[0].changed_by_employee_id, empA.id, "history actor employee A");
    eq(confirmMoves[0].changed_by_user_id, ctx.a.userId, "history actor user A");
    eq(confirmMoves[0].note, "Confirmed by A", "history note stored");
    const assignHist = hist.data.assignment_history as any[];
    eq(assignHist.length, 1, "one assignment history row");
    eq(assignHist[0].to_salesman_employee_id, empA.id, "assignment history to A");
    eq(assignHist[0].from_salesman_employee_id, null, "assignment history from null");

    const dbCod2 = await dbOne<any>(
      "SELECT status, confirmed_by_employee_id, confirmed_by_user_id FROM orders WHERE id=$1",
      [ctx.orderCod],
    );
    eq(dbCod2.status, "confirmed", "DB orderCod confirmed");
    eq(dbCod2.confirmed_by_employee_id, empA.id, "DB confirmer employee A");

    // Admin cancels the B-assigned pending order: remains visible to B, not to A / shared queue.
    const cancel = await updateOrderStatus(adminToken, ctx.orderCancelB, "cancelled", "Customer changed mind");
    expectStatus(cancel, 200, "admin cancels B-assigned pending order");
    eq(cancel.data.order.status, "cancelled", "cancelB cancelled");
    eq(cancel.data.order.payment_status, "cancelled", "unpaid cancelled payment status cancelled");
    const listA2 = orderIdList(await listOrders(tokenA, "limit=100"));
    excludesAll(listA2, [ctx.orderCancelB, ctx.orderAssignB], "A list excludes B orders (incl cancelled)");
    const listB2 = orderIdList(await listOrders(tokenB, "limit=100"));
    includesAll(listB2, [ctx.orderCancelB, ctx.orderAssignB], "B still sees own pending/cancelled orders");
    expectStatus(await getOrder(tokenB, ctx.orderCancelB), 200, "B reads own cancelled order");
    expectStatus(await getOrder(tokenA, ctx.orderCancelB), 404, "A cannot read B cancelled order");

    const byA = (await listOrders(adminToken, `salesman_id=${empA.id}&limit=100`)).data.orders as any[];
    truthy(byA.some((o) => Number(o.id) === ctx.orderCod), "admin salesman_id=A includes orderCod");
    truthy(!byA.some((o) => Number(o.id) === ctx.orderAssignB), "admin salesman_id=A excludes B order");
    const unassignedRes = await listOrders(adminToken, "unassigned=true&limit=100");
    expectStatus(unassignedRes, 200, "admin unassigned filter");
    const unassignedIds = (unassignedRes.data.orders as any[]).map((o) => Number(o.id));
    includesAll(
      unassignedIds,
      [ctx.orderStripe, ctx.orderQueueA, ctx.orderQueueB, ctx.orderUnpaidStripe],
      "unassigned filter includes queue",
    );
    excludesAll(
      unassignedIds,
      [ctx.orderCod, ctx.orderAssignB, ctx.orderCancelB],
      "unassigned filter excludes assigned orders",
    );
  });

  await scenario(7, "Admin assignment lifecycle, reassignment history and guards", async () => {
    const history = async (orderId: number) => {
      const res = await getOrder(adminToken, orderId);
      expectStatus(res, 200, "get order history");
      return (res.data.assignment_history as any[])
        .slice()
        .sort((a, b) => Number(a.id) - Number(b.id));
    };
    let h = await history(ctx.orderAssignB);
    eq(h.length, 1, "initial assignment history row");
    eq(h[0].from_salesman_employee_id, null, "initial from null");
    eq(h[0].to_salesman_employee_id, empB.id, "initial to B");
    eq(h[0].assigned_by_user_id, ctx.admin.userId, "assigned_by admin");

    let res = await assignOrder(adminToken, ctx.orderAssignB, empB.id, "repeat same");
    expectStatus(res, 200, "same assignee no-op");
    eq(res.body.message, "Order assignment unchanged.", "unchanged message");
    eq((await history(ctx.orderAssignB)).length, 1, "no history row on no-op");

    res = await assignOrder(adminToken, ctx.orderAssignB, empA.id, "reassign to A");
    expectStatus(res, 200, "reassign B->A");
    eq(res.data.order.assigned_salesman_employee_id, empA.id, "assigned A");
    h = await history(ctx.orderAssignB);
    eq(h.length, 2, "history grows on reassign");
    eq(h[1].from_salesman_employee_id, empB.id, "history from B");
    eq(h[1].to_salesman_employee_id, empA.id, "history to A");
    eq(h[1].note, "reassign to A", "history note");

    res = await assignOrder(adminToken, ctx.orderAssignB, empB.id, "back to B");
    expectStatus(res, 200, "reassign A->B");
    res = await assignOrder(adminToken, ctx.orderAssignB, null, "unassign");
    expectStatus(res, 200, "unassign order");
    eq(res.data.order.assigned_salesman_employee_id, null, "unassigned");
    eq(res.data.order.assigned_at, null, "assigned_at cleared on unassign");
    res = await assignOrder(adminToken, ctx.orderAssignB, empB.id, "final assign to B");
    expectStatus(res, 200, "final assign to B");
    eq(res.data.order.assigned_salesman_employee_id, empB.id, "final assigned B");
    truthy(res.data.order.assigned_at, "assigned_at set again");
    h = await history(ctx.orderAssignB);
    eq(h.length, 5, "total 5 history rows");
    eq(h[3].from_salesman_employee_id, empB.id, "hist3 from B");
    eq(h[3].to_salesman_employee_id, null, "hist3 to null");
    eq(h[4].from_salesman_employee_id, null, "hist4 from null");
    eq(h[4].to_salesman_employee_id, empB.id, "hist4 to B");

    expectStatus(await assignOrder(adminToken, ctx.orderAssignB, empC.id), 400, "cannot assign to non-salesman C");
    expectStatus(await assignOrder(adminToken, ctx.orderAssignB, ZERO_UUID), 404, "assign to unknown employee 404");
    expectStatus(
      await api("PATCH", `/orders/admin/${ctx.orderAssignB}/assign`, {
        token: adminToken,
        body: { salesman_employee_id: "not-a-uuid" },
      }),
      400,
      "invalid salesman uuid rejected",
    );
    expectStatus(await assignOrder(adminToken, ctx.orderCancelB, empA.id), 400, "cannot reassign cancelled order");
    const asB = await assignOrder(tokenB, ctx.orderAssignB, empA.id);
    expectStatus(asB, 403, "salesman cannot assign orders");
    eq((await history(ctx.orderAssignB)).length, 5, "no history written by rejected assigns");
  });

  await scenario(8, "Order lifecycle: payment gate, COD settlement and forward-only transitions", async () => {
    let res = await updateOrderStatus(tokenA, ctx.orderCod, "shipped", "Handed to courier");
    expectStatus(res, 200, "A ships COD order");
    eq(res.data.order.status, "shipped", "COD order shipped");
    eq(res.data.order.payment_status, "pending", "COD payment still pending when shipped");
    expectStatus(await updateOrderStatus(tokenA, ctx.orderCod, "cancelled", "Try cancel"), 400, "cannot cancel shipped order");
    expectStatus(await updateOrderStatus(adminToken, ctx.orderCod, "confirmed"), 400, "shipped->confirmed rejected");
    expectStatus(await updateOrderStatus(adminToken, ctx.orderCod, "pending"), 400, "shipped->pending rejected");

    res = await updateOrderStatus(tokenA, ctx.orderCod, "delivered", "Delivered to customer");
    expectStatus(res, 200, "A delivers COD order");
    eq(res.data.order.status, "delivered", "COD order delivered");
    eq(res.data.order.payment_status, "success", "COD payment success on delivery");
    truthy(res.data.order.paid_at, "COD paid_at set");
    eq(res.data.order.transaction_id, `COD-${res.data.order.order_number}`, "COD transaction id");
    expectStatus(await updateOrderStatus(adminToken, ctx.orderCod, "cancelled"), 400, "delivered order immutable (cancel)");
    expectStatus(await updateOrderStatus(tokenA, ctx.orderCod, "shipped"), 400, "delivered->shipped rejected");
    expectStatus(await assignOrder(adminToken, ctx.orderCod, empB.id), 400, "delivered order cannot be reassigned");

    const codHist = (await getOrder(adminToken, ctx.orderCod)).data.status_history as any[];
    eq(codHist.filter((h) => h.to_status === "confirmed").length, 1, "one confirm history row");
    eq(codHist.filter((h) => h.to_status === "shipped").length, 1, "one ship history row");
    eq(codHist.filter((h) => h.to_status === "delivered").length, 1, "one deliver history row");
    eq(codHist[0].to_status, "delivered", "history returned latest first");
    eq(codHist[0].changed_by_employee_id, empA.id, "delivery actor employee A");
    eq(codHist[0].note, "Delivered to customer", "delivery note stored");

    // Paid online order: admin assigns to A and confirms on A's behalf (credited to assigned A), then A ships.
    res = await assignOrder(adminToken, ctx.orderStripe, empA.id, "Assign paid order to A");
    expectStatus(res, 200, "assign paid order to A");
    res = await confirmOrder(adminToken, ctx.orderStripe, "Admin confirm credited to A");
    expectStatus(res, 200, "admin confirms paid order");
    eq(res.data.order.status, "confirmed", "paid order confirmed");
    eq(res.data.order.confirmed_by_employee_id, empA.id, "admin confirm credits assigned salesman A");
    eq(res.data.order.confirmed_by_user_id, ctx.admin.userId, "confirmed_by_user admin");
    truthy(res.data.order.confirmed_at, "confirmed_at set by admin");
    res = await updateOrderStatus(tokenA, ctx.orderStripe, "shipped", "Shipped paid order");
    expectStatus(res, 200, "A ships paid order");
    eq(res.data.order.status, "shipped", "paid order shipped");
    expectStatus(await updateOrderStatus(adminToken, ctx.orderStripe, "confirmed"), 400, "paid shipped->confirmed rejected");

    expectStatus(await updateOrderStatus(tokenB, ctx.orderStripe, "delivered"), 403, "B cannot update A's order");
    expectStatus(await updateOrderStatus(tokenA, ctx.orderAssignB, "cancelled"), 403, "A cannot cancel B's order");
    expectStatus(await updateOrderStatus(tokenC, ctx.orderAssignB, "cancelled"), 403, "C cannot update statuses");

    // Unpaid online order: confirmation allowed (payment-independent), shipping/delivery gated on payment.
    res = await confirmOrder(adminToken, ctx.orderUnpaidStripe, "Admin confirms unpaid online order");
    expectStatus(res, 200, "confirm unpaid online order");
    eq(res.data.order.confirmed_by_employee_id, null, "admin confirm of unassigned order credits no salesman");
    eq(res.data.order.confirmed_by_user_id, ctx.admin.userId, "unpaid order confirmed_by admin");
    expectStatus(await updateOrderStatus(adminToken, ctx.orderUnpaidStripe, "shipped"), 400, "unpaid non-COD cannot ship");
    expectStatus(await updateOrderStatus(adminToken, ctx.orderUnpaidStripe, "delivered"), 400, "unpaid non-COD cannot deliver");
    expectStatus(await updateOrderStatus(adminToken, ctx.orderQueueA, "shipped"), 400, "pending->shipped rejected");
    expectStatus(await updateOrderStatus(adminToken, ctx.orderQueueA, "delivered"), 400, "pending->delivered rejected");
    res = await updateOrderStatus(adminToken, ctx.orderUnpaidStripe, "cancelled", "Unpaid order cancelled");
    expectStatus(res, 200, "cancel confirmed unpaid order before shipping");
    eq(res.data.order.status, "cancelled", "unpaid order cancelled");
    eq(res.data.order.payment_status, "cancelled", "unpaid cancelled payment status");
    expectStatus(await confirmOrder(adminToken, ctx.orderUnpaidStripe), 400, "cannot confirm cancelled order");
    expectStatus(await updateOrderStatus(adminToken, ctx.orderUnpaidStripe, "confirmed"), 400, "cancelled order immutable");
  });

  await scenario(9, "Unassigned queue confirmation auto-claims once and rejects duplicates", async () => {
    let res = await confirmOrder(tokenA, ctx.orderQueueA, "Queue claim by A");
    expectStatus(res, 200, "A confirms from queue");
    let order = res.data.order;
    eq(order.status, "confirmed", "queue order confirmed");
    eq(order.assigned_salesman_employee_id, empA.id, "auto-claimed by A");
    eq(order.confirmed_by_employee_id, empA.id, "confirmed_by A");
    truthy(order.assigned_at, "auto-claim sets assigned_at");
    eq(order.assigned_by_user_id, null, "auto-claim has no assigning admin");
    expectStatus(await confirmOrder(tokenA, ctx.orderQueueA), 409, "duplicate confirm by A rejected");
    expectStatus(await confirmOrder(tokenB, ctx.orderQueueA), 403, "B cannot confirm A-claimed order");
    expectStatus(await confirmOrder(adminToken, ctx.orderQueueA), 409, "admin duplicate confirm rejected");

    res = await confirmOrder(tokenB, ctx.orderQueueB, "Queue claim by B");
    expectStatus(res, 200, "B confirms from queue");
    order = res.data.order;
    eq(order.status, "confirmed", "B queue order confirmed");
    eq(order.assigned_salesman_employee_id, empB.id, "auto-claimed by B");
    eq(order.confirmed_by_employee_id, empB.id, "confirmed_by B");

    expectStatus(await getOrder(tokenA, ctx.orderQueueB), 404, "A loses visibility of B-claimed order");
    const listA = orderIdList(await listOrders(tokenA, "limit=100"));
    excludesAll(listA, [ctx.orderQueueB], "A list excludes B-claimed order");

    // Unauthorized salesman gets 403 without learning the order's state; the owner gets 400.
    expectStatus(
      await confirmOrder(tokenA, ctx.orderCancelB),
      403,
      "A cannot confirm B's cancelled order",
    );
    expectStatus(
      await confirmOrder(tokenB, ctx.orderCancelB),
      400,
      "owner cannot confirm cancelled B order",
    );

    const dbQueueA = await dbOne<any>(
      "SELECT status, assigned_salesman_employee_id, confirmed_by_employee_id, confirmed_by_user_id, assigned_by_user_id FROM orders WHERE id=$1",
      [ctx.orderQueueA],
    );
    eq(dbQueueA.assigned_salesman_employee_id, empA.id, "DB queueA assigned A");
    eq(dbQueueA.confirmed_by_user_id, ctx.a.userId, "DB queueA confirmed_by user A");
    eq(dbQueueA.assigned_by_user_id, null, "DB queueA no assigning admin");
  });

  await scenario(10, "Follow-up scheduling, completion rules, overdue view and ownership", async () => {
    const fuFutureAt = `${ctx.tomorrow}T10:00:00+06:00`;
    const fuNextAt = `${addDays(ctx.tomorrow, 1)}T10:00:00+06:00`;
    const fuOverdueAt = `${ctx.day2}T10:00:00+06:00`;
    const fuOldAt = `${addDays(ctx.today, -5)}T10:00:00+06:00`;
    // Scheduled in the future (but inside the query period) so this row is not
    // counted as overdue while it is still pending.
    const fuCompletedAt = `${ctx.tomorrow}T23:00:00+06:00`;

    let res = await api("POST", "/salesman/followups", {
      token: tokenA,
      body: {
        customer_user_id: ctx.custRefA.userId,
        order_id: ctx.orderCod,
        note: "Discuss delivery feedback",
        follow_up_at: fuFutureAt,
        next_follow_up_at: fuNextAt,
      },
    });
    expectStatus(res, 201, "create future follow-up");
    const fuFuture = res.data.followup;
    ctx.fuFuture = fuFuture;
    eq(fuFuture.status, "pending", "new follow-up pending");
    eq(fuFuture.salesman_employee_id, empA.id, "follow-up salesman A");
    eq(fuFuture.customer_user_id, ctx.custRefA.userId, "follow-up customer");
    eq(fuFuture.order_id, ctx.orderCod, "follow-up linked order");
    eq(fuFuture.outcome, null, "outcome null initially");
    eq(fuFuture.completed_at, null, "completed_at null initially");
    eq(fuFuture.created_by_user_id, ctx.a.userId, "created_by A");
    truthy(fuFuture.next_follow_up_at, "next_follow_up_at stored");
    eq(fuFuture.is_overdue, false, "future follow-up not overdue");

    res = await api("POST", "/salesman/followups", {
      token: tokenA,
      body: { customer_user_id: ctx.custRefA.userId, note: "Overdue call", follow_up_at: fuOverdueAt },
    });
    expectStatus(res, 201, "create overdue follow-up");
    ctx.fuOverdue = res.data.followup;
    eq(ctx.fuOverdue.status, "pending", "overdue follow-up pending");

    res = await api("POST", "/salesman/followups", {
      token: tokenA,
      body: { customer_user_id: ctx.custRefA.userId, note: "Old pending", follow_up_at: fuOldAt },
    });
    expectStatus(res, 201, "create out-of-period pending follow-up");
    ctx.fuOld = res.data.followup;

    res = await api("POST", "/salesman/followups", {
      token: tokenA,
      body: { customer_user_id: ctx.custRefA.userId, note: "Close the loop", follow_up_at: fuCompletedAt },
    });
    expectStatus(res, 201, "create follow-up to complete");
    ctx.fuCompleted = res.data.followup;

    let perfA = await myPerf(tokenA);
    eq(perfA.followups.total_in_period, 3, "follow-ups in period count (future+overdue+completed)");
    eq(perfA.followups.pending, 3, "all new follow-ups pending");
    eq(perfA.followups.completed, 0, "none completed yet");
    eq(perfA.followups.completion_rate, 0, "completion rate 0 while all pending");
    eq(perfA.followups.overdue, 1, "one overdue in period");

    expectStatus(
      await api("PATCH", `/salesman/followups/${ctx.fuCompleted.id}`, {
        token: tokenA,
        body: { status: "completed" },
      }),
      400,
      "complete without outcome rejected",
    );
    expectStatus(
      await api("PATCH", `/salesman/followups/${ctx.fuCompleted.id}`, {
        token: tokenA,
        body: { status: "completed", outcome: "   " },
      }),
      400,
      "complete with blank outcome rejected",
    );
    res = await api("PATCH", `/salesman/followups/${ctx.fuCompleted.id}`, {
      token: tokenA,
      body: { status: "completed", outcome: "Customer interested in bundle offer", note: "Spoke on phone" },
    });
    expectStatus(res, 200, "complete follow-up with outcome");
    const completed = res.data.followup;
    eq(completed.status, "completed", "completed status");
    eq(completed.outcome, "Customer interested in bundle offer", "outcome persisted");
    eq(completed.note, "Spoke on phone", "note updated on completion");
    truthy(completed.completed_at, "completed_at set");
    eq(completed.completed_by_user_id, ctx.a.userId, "completed_by A");
    eq(completed.is_overdue, false, "completed not overdue");

    res = await api("PATCH", `/salesman/followups/${ctx.fuFuture.id}`, {
      token: tokenA,
      body: { note: "Rescheduled call", next_follow_up_at: fuNextAt, follow_up_at: fuFutureAt },
    });
    expectStatus(res, 200, "reschedule own pending follow-up");
    eq(res.data.followup.note, "Rescheduled call", "note changed");
    eq(res.data.followup.status, "pending", "still pending after reschedule");
    res = await api("PATCH", `/salesman/followups/${ctx.fuFuture.id}`, {
      token: tokenA,
      body: { next_follow_up_at: null },
    });
    expectStatus(res, 200, "clear next_follow_up_at");
    eq(res.data.followup.next_follow_up_at, null, "next_follow_up_at cleared");

    // Creation/ownership/eligibility guards.
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: tokenA,
        body: {
          customer_user_id: ctx.custRefA.userId,
          note: "x",
          follow_up_at: fuFutureAt,
          status: "completed",
        },
      }),
      400,
      "create with completed status rejected",
    );
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: tokenB,
        body: { customer_user_id: ctx.custRefA.userId, note: "x", follow_up_at: fuFutureAt },
      }),
      403,
      "B cannot create for A's customer",
    );
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: tokenA,
        body: { customer_user_id: ctx.custB.userId, note: "x", follow_up_at: fuFutureAt },
      }),
      403,
      "A cannot create for B's customer",
    );
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: tokenA,
        body: { customer_user_id: ctx.custPendingA.userId, note: "x", follow_up_at: fuFutureAt },
      }),
      403,
      "unverified attribution cannot get follow-ups",
    );
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: tokenA,
        body: { customer_user_id: ctx.custExistingVerified.userId, note: "x", follow_up_at: fuFutureAt },
      }),
      403,
      "unattributed customer cannot get follow-ups",
    );
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: tokenA,
        body: { customer_user_id: ctx.a.userId, note: "x", follow_up_at: fuFutureAt },
      }),
      404,
      "non-customer user rejected",
    );
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: tokenA,
        body: {
          customer_user_id: ctx.custRefA.userId,
          order_id: ctx.orderAssignB,
          note: "x",
          follow_up_at: fuFutureAt,
        },
      }),
      400,
      "order of another customer rejected",
    );
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: tokenA,
        body: {
          customer_user_id: ctx.custRefA.userId,
          salesman_employee_id: empB.id,
          note: "x",
          follow_up_at: fuFutureAt,
        },
      }),
      403,
      "A cannot create for another salesman",
    );
    expectStatus(
      await api("PATCH", `/salesman/followups/${ctx.fuFuture.id}`, {
        token: tokenB,
        body: { note: "hijack" },
      }),
      403,
      "B cannot edit A's follow-up",
    );
    expectStatus(
      await api("PATCH", `/salesman/followups/${ctx.fuFuture.id}`, {
        token: tokenC,
        body: { note: "hijack" },
      }),
      403,
      "C cannot edit follow-ups",
    );
    expectStatus(
      await api("PATCH", "/salesman/followups/999999999", { token: tokenA, body: { note: "missing" } }),
      404,
      "unknown follow-up 404",
    );
    expectStatus(
      await api("PATCH", "/salesman/followups/abc", { token: tokenA, body: { note: "bad" } }),
      400,
      "non-numeric follow-up id 400",
    );
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: tokenA,
        body: { customer_user_id: "not-a-uuid", follow_up_at: fuFutureAt },
      }),
      400,
      "invalid customer id 400",
    );
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: tokenA,
        body: { customer_user_id: ctx.custRefA.userId, follow_up_at: "not-a-date" },
      }),
      400,
      "invalid follow_up_at 400",
    );

    // Own lists and filters for A.
    let listRes = await api("GET", "/salesman/followups", { token: tokenA });
    expectStatus(listRes, 200, "A lists follow-ups");
    eq(listRes.data.followups.length, 4, "A sees own 4 follow-ups");
    const pendingList = (await api("GET", "/salesman/followups?status=pending", { token: tokenA }))
      .data.followups as any[];
    eq(pendingList.length, 3, "A pending filter count");
    truthy(pendingList.every((f) => f.status === "pending"), "pending filter status");
    const completedList = (await api("GET", "/salesman/followups?status=completed", { token: tokenA }))
      .data.followups as any[];
    eq(completedList.length, 1, "A completed filter count");
    eq(completedList[0].id, ctx.fuCompleted.id, "completed filter id");
    const overdueList = (await api("GET", "/salesman/followups?overdue=true", { token: tokenA }))
      .data.followups as any[];
    const overdueIds = overdueList.map((f) => Number(f.id)).sort((a, b) => a - b);
    eq(
      overdueIds.join(","),
      [ctx.fuOverdue.id, ctx.fuOld.id].sort((a, b) => a - b).join(","),
      "overdue filter includes in+out-of-period pending",
    );
    truthy(overdueList.every((f) => f.is_overdue === true), "overdue flags true");
    const periodList = (
      await api("GET", `/salesman/followups?${ctx.periodQ}`, { token: tokenA })
    ).data.followups as any[];
    eq(periodList.length, 3, "period-filtered follow-ups = 3 (old excluded)");
    includesAll(
      periodList.map((f) => Number(f.id)),
      [ctx.fuFuture.id, ctx.fuOverdue.id, ctx.fuCompleted.id],
      "period list ids",
    );
    excludesAll(periodList.map((f) => Number(f.id)), [ctx.fuOld.id], "period list excludes old");
    const byCustomer = (
      await api("GET", `/salesman/followups?customer_id=${ctx.custRefA.userId}`, { token: tokenA })
    ).data.followups as any[];
    eq(byCustomer.length, 4, "customer_id filter");
    const bySearch = (
      await api("GET", `/salesman/followups?search=${encodeURIComponent("Ref A")}`, { token: tokenA })
    ).data.followups as any[];
    eq(bySearch.length, 4, "search filter matches customer name");
    const byBadSearch = (
      await api("GET", `/salesman/followups?search=${encodeURIComponent("no-such-customer")}`, {
        token: tokenA,
      })
    ).data.followups as any[];
    eq(byBadSearch.length, 0, "search filter excludes non-matching");

    // Admin creates and completes a follow-up for B's customer.
    eq(
      ((await api("GET", "/salesman/followups", { token: tokenB })).data.followups as any[]).length,
      0,
      "B has no follow-ups yet",
    );
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: adminToken,
        body: { customer_user_id: ctx.custB.userId, note: "Admin no target", follow_up_at: fuOverdueAt },
      }),
      400,
      "admin create requires salesman_employee_id",
    );
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: adminToken,
        body: {
          salesman_employee_id: empB.id,
          customer_user_id: ctx.custRefA.userId,
          note: "Wrong owner",
          follow_up_at: fuOverdueAt,
        },
      }),
      403,
      "admin cannot attach A's customer to B",
    );
    res = await api("POST", "/salesman/followups", {
      token: adminToken,
      body: {
        salesman_employee_id: empB.id,
        customer_user_id: ctx.custB.userId,
        note: "Admin created for B",
        follow_up_at: fuOverdueAt,
      },
    });
    expectStatus(res, 201, "admin creates follow-up for B");
    ctx.fuB = res.data.followup;
    eq(ctx.fuB.salesman_employee_id, empB.id, "admin-created follow-up on B");
    eq(ctx.fuB.created_by_user_id, ctx.admin.userId, "created_by admin");
    res = await api("PATCH", `/admin/salesmen/followups/${ctx.fuB.id}`, {
      token: adminToken,
      body: { status: "completed", outcome: "Admin-recorded outcome" },
    });
    expectStatus(res, 200, "admin completes B follow-up");
    eq(res.data.followup.status, "completed", "B follow-up completed");
    eq(res.data.followup.completed_by_user_id, ctx.admin.userId, "completed_by admin");
    expectStatus(
      await api("PATCH", `/admin/salesmen/followups/${ctx.fuB.id}`, {
        token: tokenA,
        body: { note: "nope" },
      }),
      403,
      "salesman cannot use admin follow-up endpoint",
    );
    const bList = (await api("GET", "/salesman/followups", { token: tokenB })).data.followups as any[];
    eq(bList.length, 1, "B sees admin-created follow-up");
    eq(bList[0].status, "completed", "B follow-up completed in list");
    expectStatus(
      await api("PATCH", `/salesman/followups/${ctx.fuB.id}`, {
        token: tokenA,
        body: { note: "cross" },
      }),
      403,
      "A cannot edit B's follow-up",
    );

    // Admin inspection endpoints.
    const adminA = await api("GET", `/admin/salesmen/followups?salesman_id=${empA.id}`, {
      token: adminToken,
    });
    expectStatus(adminA, 200, "admin lists A follow-ups");
    eq(adminA.data.followups.length, 4, "admin sees 4 for A");
    const adminACompleted = await api(
      "GET",
      `/admin/salesmen/followups?salesman_id=${empA.id}&status=completed`,
      { token: adminToken },
    );
    eq(adminACompleted.data.followups.length, 1, "admin completed filter for A");
    const adminAOverdue = await api(
      "GET",
      `/admin/salesmen/followups?salesman_id=${empA.id}&overdue=true`,
      { token: adminToken },
    );
    eq(adminAOverdue.data.followups.length, 2, "admin overdue filter for A (in+out period)");
    const adminASearch = await api(
      "GET",
      `/admin/salesmen/followups?salesman_id=${empA.id}&search=${encodeURIComponent("Ref A")}`,
      { token: adminToken },
    );
    eq(adminASearch.data.followups.length, 4, "admin search filter");
    const adminB = await api("GET", `/admin/salesmen/followups?salesman_id=${empB.id}`, {
      token: adminToken,
    });
    eq(adminB.data.followups.length, 1, "admin sees 1 follow-up for B");
  });

  await scenario(
    11,
    "Performance metrics aggregate onboarding, orders, follow-ups and HRM attendance without double counting",
    async () => {
      const hrm = await api(
        "GET",
        `/hrm/performance?${ctx.periodQ}&limit=100&department=${encodeURIComponent("Sales")}`,
        { token: adminToken },
      );
      expectStatus(hrm, 200, "GET /hrm/performance");
      const hrmRows = hrm.data.leaderboard as any[];
      const hrmA = hrmRows.find((r) => r.employee_id === empA.id);
      truthy(hrmA, "HRM performance row exists for A");
      eq(hrmA.scheduled_days, 2, "HRM A scheduled days");
      eq(hrmA.late_days, 1, "HRM A late days");
      eq(hrmA.absent_days, 1, "HRM A absent days");
      eq(hrmA.present_days, 0, "HRM A present_days (late is separate)");
      eq(hrmA.attendance_records, 2, "HRM A attendance records");

      const perfA = await myPerf(tokenA);
      const perfB = await myPerf(tokenB);
      ctx.perfA = perfA;
      ctx.perfB = perfB;
      const target = perfA.onboarding.target;
      const w = perfA.scoring.configured_weights;
      const wTotal = w.onboarding + w.confirmation + w.followup + w.attendance;
      approx(wTotal, 1, "configured weights sum to 1", 0.001);

      // A: onboarding
      eq(perfA.onboarding.new_customers, 2, "A new verified customers");
      eq(perfA.onboarding.by_method.referral_link, 1, "A referral");
      eq(perfA.onboarding.by_method.assisted_registration, 1, "A assisted");
      eq(perfA.onboarding.total_attributed_customers, 2, "A total verified attributed");
      eq(perfA.onboarding.target, target, "A target");
      approx(perfA.onboarding.score, Math.min(100, round2((2 / target) * 100)), "A onboarding score");
      const onboardEmails = perfA.onboarding.onboarded_customers.map((c: any) => c.email).sort();
      eq(
        onboardEmails.join(","),
        [ctx.custRefA.email, ctx.custAssistA.email].sort().join(","),
        "A onboarded customers are exactly the two verified ones",
      );
      truthy(
        !perfA.onboarding.onboarded_customers.some((c: any) => c.email === ctx.custPendingA.email),
        "unverified excluded from onboarded list",
      );

      // A: orders
      eq(perfA.orders.assigned_orders, 3, "A assigned orders (Cod, Stripe, QueueA)");
      eq(perfA.orders.confirmed_orders, 3, "A confirmed orders");
      eq(perfA.orders.pending_orders, 0, "A pending orders");
      eq(perfA.orders.cancelled_orders, 0, "A cancelled orders");
      eq(perfA.orders.shipped_orders, 1, "A shipped orders");
      eq(perfA.orders.delivered_orders, 1, "A delivered orders");
      eq(perfA.orders.confirmed_from_queue, 1, "A confirmed from queue");
      eq(perfA.orders.confirmation_rate, 100, "A confirmation rate 100");

      // A: follow-ups and attendance
      eq(perfA.followups.total_in_period, 3, "A follow-ups in period");
      eq(perfA.followups.completed, 1, "A follow-ups completed");
      eq(perfA.followups.pending, 2, "A follow-ups pending");
      eq(perfA.followups.overdue, 1, "A overdue in period");
      eq(perfA.followups.completion_rate, 33.33, "A follow-up completion rate");
      eq(perfA.followups.completed_all_time, 1, "A completed all time");
      eq(perfA.followups.assigned_customers, 2, "A assigned customers (verified)");
      truthy(perfA.followups.last_follow_up_at, "A last follow-up timestamp");
      eq(perfA.attendance.source, "hrm", "A attendance source hrm");
      eq(perfA.attendance.scheduled_days, 2, "A attendance scheduled days");
      eq(perfA.attendance.late_days, 1, "A attendance late days");
      eq(perfA.attendance.absent_days, 1, "A attendance absent days");
      eq(perfA.attendance.present_days, 0, "A attendance present days");
      eq(perfA.attendance.half_days, 0, "A attendance half days");
      eq(perfA.attendance.attendance_rate, hrmA.breakdown.attendance_rate, "A attendance rate matches HRM");
      eq(perfA.attendance.punctuality_rate, hrmA.breakdown.punctuality_rate, "A punctuality matches HRM");
      approx(perfA.attendance.attendance_rate, 42.5, "A weighted attendance rate 0.85/2");
      eq(perfA.attendance.punctuality_rate, 0, "A punctuality 0 (1 late of 1 attended)");
      eq(perfA.attendance.score, hrmA.score, "A attendance score matches HRM score");
      truthy(hrmA.score > 0, "HRM A score non-zero");

      // A: overall formula
      const compA = perfA.scoring.components;
      eq(compA.onboarding_score, perfA.onboarding.score, "component onboarding");
      eq(compA.confirmation_score, perfA.orders.confirmation_rate, "component confirmation");
      eq(compA.followup_score, perfA.followups.completion_rate, "component followup");
      eq(compA.attendance_score, perfA.attendance.score, "component attendance");
      const expectedOverallA = round2(
        (compA.onboarding_score * w.onboarding +
          compA.confirmation_score * w.confirmation +
          compA.followup_score * w.followup +
          compA.attendance_score * w.attendance) /
          wTotal,
      );
      approx(perfA.overall_score, expectedOverallA, "A overall formula", 0.02);
      truthy(
        typeof perfA.scoring.formula === "string" && perfA.scoring.formula.length > 20,
        "formula exposed",
      );
      truthy(perfA.scoring.definitions?.onboarding_score, "definitions exposed");

      // B: full metric set
      eq(perfB.onboarding.new_customers, 1, "B new verified customers");
      eq(perfB.onboarding.by_method.referral_link, 1, "B referral");
      eq(perfB.onboarding.by_method.assisted_registration, 0, "B assisted 0");
      eq(perfB.onboarding.total_attributed_customers, 1, "B total attributed");
      approx(
        perfB.onboarding.score,
        Math.min(100, round2((1 / perfB.onboarding.target) * 100)),
        "B onboarding score",
      );
      eq(perfB.orders.assigned_orders, 3, "B assigned orders (QueueB, AssignB, CancelB)");
      eq(perfB.orders.confirmed_orders, 1, "B confirmed orders");
      eq(perfB.orders.pending_orders, 1, "B pending orders");
      eq(perfB.orders.cancelled_orders, 1, "B cancelled unconfirmed orders");
      eq(perfB.orders.shipped_orders, 0, "B shipped orders");
      eq(perfB.orders.delivered_orders, 0, "B delivered orders");
      eq(perfB.orders.confirmed_from_queue, 1, "B confirmed from queue");
      eq(perfB.orders.confirmation_rate, 33.33, "B confirmation rate 1/3");
      eq(perfB.followups.total_in_period, 1, "B follow-ups in period");
      eq(perfB.followups.completed, 1, "B completed follow-ups");
      eq(perfB.followups.pending, 0, "B pending follow-ups");
      eq(perfB.followups.overdue, 0, "B overdue");
      eq(perfB.followups.completion_rate, 100, "B follow-up rate");
      eq(perfB.followups.assigned_customers, 1, "B assigned customers");
      const hrmB = hrmRows.find((r) => r.employee_id === empB.id);
      truthy(hrmB, "HRM row for B exists");
      eq(perfB.attendance.scheduled_days, hrmB.scheduled_days, "B scheduled days match HRM");
      eq(perfB.attendance.score, hrmB.score, "B attendance score matches HRM");
      const compB = perfB.scoring.components;
      const wB = perfB.scoring.configured_weights;
      const expectedOverallB = round2(
        compB.onboarding_score * wB.onboarding +
          compB.confirmation_score * wB.confirmation +
          compB.followup_score * wB.followup +
          compB.attendance_score * wB.attendance,
      );
      approx(perfB.overall_score, expectedOverallB, "B overall formula", 0.02);

      // Admin detail matches the workspace payload.
      const detailA = await adminDetail(empA.id);
      eq(detailA.overall_score, perfA.overall_score, "admin detail matches workspace overall");
      eq(detailA.orders.confirmed_orders, perfA.orders.confirmed_orders, "admin detail confirmed matches");
      eq(detailA.onboarding.new_customers, perfA.onboarding.new_customers, "admin detail onboarding matches");
      eq(detailA.period.from, ctx.periodFrom, "detail period from");
      eq(detailA.period.to, ctx.periodTo, "detail period to");

      // Out-of-period query zeroes everything (no leakage).
      const oldQ = "from=2025-01-01&to=2025-01-02";
      const oldA = await myPerf(tokenA, oldQ);
      eq(oldA.period.from, "2025-01-01", "old period from");
      eq(oldA.onboarding.new_customers, 0, "old period onboarding 0");
      eq(oldA.onboarding.total_attributed_customers, 0, "old period attributed 0");
      eq(oldA.orders.confirmed_orders, 0, "old period confirmed 0");
      eq(oldA.orders.assigned_orders, 0, "old period assigned 0");
      eq(oldA.followups.total_in_period, 0, "old period followups 0");
      eq(oldA.attendance.score, 0, "old period attendance 0");
      eq(oldA.overall_score, 0, "old period overall 0");

      // Dashboard snapshot is consistent with the metrics.
      const dash = await api("GET", `/salesman/dashboard?${ctx.periodQ}`, { token: tokenA });
      expectStatus(dash, 200, "GET /salesman/dashboard A");
      eq(dash.data.overall_score, perfA.overall_score, "dashboard overall score");
      eq(dash.data.metrics.orders.confirmed_orders, 3, "dashboard confirmed orders");
      eq(dash.data.referral_code, ctx.codeA, "dashboard referral code");
      eq(
        dash.data.referral_link_path,
        `/register?ref=${encodeURIComponent(ctx.codeA)}`,
        "dashboard referral link",
      );
      eq(dash.data.order_status_counts.delivered, 1, "dashboard delivered count");
      eq(dash.data.order_status_counts.shipped, 1, "dashboard shipped count");
      eq(dash.data.order_status_counts.confirmed, 1, "dashboard confirmed count");
      eq(dash.data.order_status_counts.pending, 0, "dashboard pending count 0");
      eq(dash.data.order_status_counts.cancelled, 0, "dashboard cancelled count 0");
      truthy(
        (dash.data.recent_customers as any[]).every((c: any) => c.verified_at),
        "dashboard recent customers verified only",
      );
      eq((dash.data.recent_followups as any[]).length, 4, "dashboard recent followups");
      eq((dash.data.recent_orders as any[]).length, 3, "dashboard recent orders (A owns 3)");
    },
  );

  await scenario(12, "Configurable transparent scoring weights validation and recomputation", async () => {
    const before = await api("GET", "/admin/salesmen/performance-settings", { token: adminToken });
    expectStatus(before, 200, "get scoring settings");
    const s0 = before.data.settings;
    approx(
      s0.onboarding_weight + s0.confirmation_weight + s0.followup_weight + s0.attendance_weight,
      1,
      "initial weights sum to 1",
      0.001,
    );
    truthy(s0.onboarding_target >= 1, "initial target set");
    truthy(s0.updated_at, "settings have updated_at");

    const put = (body: any) => api("PUT", "/admin/salesmen/performance-settings", { token: adminToken, body });
    expectStatus(
      await put({ onboarding_weight: 0.5, confirmation_weight: 0.5, followup_weight: 0.5, attendance_weight: 0.1, onboarding_target: 5 }),
      400,
      "weights not summing to 1 rejected",
    );
    expectStatus(
      await put({ onboarding_weight: 0.4, confirmation_weight: 0.3, followup_weight: 0.3, attendance_weight: 0.1, onboarding_target: 5 }),
      400,
      "weights summing >1 rejected",
    );
    expectStatus(
      await put({ onboarding_weight: -0.1, confirmation_weight: 0.5, followup_weight: 0.3, attendance_weight: 0.3, onboarding_target: 5 }),
      400,
      "negative weight rejected",
    );
    expectStatus(
      await put({ onboarding_weight: 0.25, confirmation_weight: 0.25, followup_weight: 0.25, attendance_weight: 0.25, onboarding_target: 0 }),
      400,
      "target 0 rejected",
    );
    expectStatus(
      await put({ onboarding_weight: 0.25, confirmation_weight: 0.25, followup_weight: 0.25, onboarding_target: 5 }),
      400,
      "missing field rejected",
    );
    const sAfterBad = (await api("GET", "/admin/salesmen/performance-settings", { token: adminToken }))
      .data.settings;
    eq(sAfterBad.onboarding_weight, s0.onboarding_weight, "invalid updates did not change weight");
    eq(sAfterBad.onboarding_target, s0.onboarding_target, "invalid updates did not change target");

    const custom = {
      onboarding_weight: 0.4,
      confirmation_weight: 0.2,
      followup_weight: 0.1,
      attendance_weight: 0.3,
      onboarding_target: 4,
    };
    const upd = await put(custom);
    expectStatus(upd, 200, "update valid scoring settings");
    const s1 = upd.data.settings;
    eq(s1.onboarding_weight, 0.4, "updated onboarding weight");
    eq(s1.confirmation_weight, 0.2, "updated confirmation weight");
    eq(s1.followup_weight, 0.1, "updated followup weight");
    eq(s1.attendance_weight, 0.3, "updated attendance weight");
    eq(s1.onboarding_target, 4, "updated onboarding target");
    eq(s1.updated_by, ctx.admin.userId, "settings updated_by admin");

    const perfA = await myPerf(tokenA);
    const perfB = await myPerf(tokenB);
    eq(perfA.scoring.onboarding_target, 4, "performance reflects target 4");
    eq(perfA.scoring.configured_weights.onboarding, 0.4, "performance reflects custom onboarding weight");
    eq(perfA.scoring.configured_weights.attendance, 0.3, "performance reflects attendance weight");
    eq(perfA.onboarding.target, 4, "onboarding target in payload");
    approx(perfA.onboarding.score, 50, "A onboarding score 2/4 = 50");
    approx(perfB.onboarding.score, 25, "B onboarding score 1/4 = 25");
    const cA = perfA.scoring.components;
    const expA = round2(
      cA.onboarding_score * 0.4 +
        cA.confirmation_score * 0.2 +
        cA.followup_score * 0.1 +
        cA.attendance_score * 0.3,
    );
    approx(perfA.overall_score, expA, "A overall under custom weights", 0.02);
    const cB = perfB.scoring.components;
    const expB = round2(
      cB.onboarding_score * 0.4 +
        cB.confirmation_score * 0.2 +
        cB.followup_score * 0.1 +
        cB.attendance_score * 0.3,
    );
    approx(perfB.overall_score, expB, "B overall under custom weights", 0.02);

    const lb = await api("GET", `/admin/salesmen?${ctx.periodQ}`, { token: adminToken });
    expectStatus(lb, 200, "leaderboard under custom weights");
    eq(lb.data.scoring.configured_weights.onboarding, 0.4, "leaderboard custom weight");
    eq(lb.data.scoring.onboarding_target, 4, "leaderboard target 4");
    const rowA = (lb.data.leaderboard as any[]).find((r) => r.salesman.id === empA.id);
    truthy(rowA, "leaderboard row A");
    approx(rowA.overall_score, perfA.overall_score, "leaderboard row A matches performance");

    expectStatus(await put({ ...custom, onboarding_target: 1 }), 200, "set target 1");
    const cappedA = await myPerf(tokenA);
    const cappedB = await myPerf(tokenB);
    eq(cappedA.scoring.onboarding_target, 1, "target 1 reflected");
    eq(cappedA.onboarding.score, 100, "A onboarding capped at 100");
    eq(cappedB.onboarding.score, 100, "B onboarding capped at 100");

    const restore = await put({
      onboarding_weight: s0.onboarding_weight,
      confirmation_weight: s0.confirmation_weight,
      followup_weight: s0.followup_weight,
      attendance_weight: s0.attendance_weight,
      onboarding_target: s0.onboarding_target,
    });
    expectStatus(restore, 200, "restore settings");
    approx(restore.data.settings.onboarding_weight, s0.onboarding_weight, "restored onboarding weight");
    eq(restore.data.settings.onboarding_target, s0.onboarding_target, "restored target");
    const perfARestored = await myPerf(tokenA);
    eq(perfARestored.onboarding.target, s0.onboarding_target, "restored target in performance");
    approx(perfARestored.overall_score, ctx.perfA.overall_score, "restored overall score", 0.02);
  });

  await scenario(13, "Leaderboard, directory, candidates, detail and order/customer views", async () => {
    const lb = await api("GET", `/admin/salesmen?${ctx.periodQ}`, { token: adminToken });
    expectStatus(lb, 200, "GET /admin/salesmen");
    const board = lb.data.leaderboard as any[];
    const ids = board.map((r) => r.salesman.id);
    includesAll(ids, [empA.id, empB.id], "leaderboard includes A and B");
    truthy(!ids.includes(empC.id), "leaderboard excludes non-salesman C");
    eq(lb.data.total_salesmen, board.length, "total_salesmen equals rows");
    truthy(board.length >= 2, "at least 2 salesmen");
    for (let i = 0; i < board.length; i++) {
      eq(board[i].rank, i + 1, `rank sequential at ${i}`);
      if (i > 0) truthy(board[i - 1].overall_score >= board[i].overall_score, "leaderboard sorted descending");
    }
    const mean = round2(board.reduce((s, r) => s + r.overall_score, 0) / board.length);
    approx(lb.data.average_score, mean, "average score matches rows", 0.02);
    const rowA = board.find((r) => r.salesman.id === empA.id);
    const rowB = board.find((r) => r.salesman.id === empB.id);
    approx(rowA.overall_score, ctx.perfA.overall_score, "leaderboard A overall matches workspace");
    approx(rowB.overall_score, ctx.perfB.overall_score, "leaderboard B overall matches workspace");
    eq(rowA.orders.confirmed_orders, 3, "leaderboard A confirmed");
    eq(rowB.orders.pending_orders, 1, "leaderboard B pending");
    eq(lb.data.period.from, ctx.periodFrom, "leaderboard period from");
    eq(lb.data.scoring.onboarding_target, ctx.perfA.onboarding.target, "leaderboard target matches");

    const search = await api(
      "GET",
      `/admin/salesmen?${ctx.periodQ}&search=${encodeURIComponent(`Salesman A ${RUN_ID}`)}`,
      { token: adminToken },
    );
    expectStatus(search, 200, "leaderboard search");
    const searchIds = (search.data.leaderboard as any[]).map((r) => r.salesman.id);
    includesAll(searchIds, [empA.id], "search includes A");
    excludesAll(searchIds, [empB.id, empC.id], "search excludes B and C");

    const dir = await api("GET", "/admin/salesmen/directory", { token: adminToken });
    expectStatus(dir, 200, "GET directory");
    const dirIds = (dir.data.salesmen as any[]).map((s) => s.id);
    includesAll(dirIds, [empA.id, empB.id], "directory includes A and B");
    excludesAll(dirIds, [empC.id], "directory excludes C");

    const cand = await api("GET", "/admin/salesmen/candidates", { token: adminToken });
    expectStatus(cand, 200, "GET candidates");
    const candRows = cand.data.employees as any[];
    const cA = candRows.find((e) => e.id === empA.id);
    const cB = candRows.find((e) => e.id === empB.id);
    const cC = candRows.find((e) => e.id === empC.id);
    truthy(cA && cB && cC, "candidates include A, B, C");
    eq(cA.is_salesman, true, "candidate A is_salesman");
    eq(cB.is_salesman, true, "candidate B is_salesman");
    eq(cC.is_salesman, false, "candidate C not salesman");
    eq(cA.user_role, "employee", "candidate user role");
    truthy(cA.user_is_active, "candidate active");

    const detailA = await adminDetail(empA.id);
    eq(detailA.salesman.id, empA.id, "detail salesman id");
    eq(detailA.salesman.is_salesman, true, "detail is_salesman");
    eq(detailA.referral_link_path, `/register?ref=${encodeURIComponent(ctx.codeA)}`, "detail referral link");
    truthy(
      (detailA.recent_customers as any[]).some((c: any) => c.customer_user_id === ctx.custPendingA.userId),
      "detail recent customers include pending attribution",
    );
    eq((detailA.recent_followups as any[]).length, 4, "detail recent follow-ups");
    expectStatus(
      await api("GET", `/admin/salesmen/${empC.id}?${ctx.periodQ}`, { token: adminToken }),
      404,
      "detail for non-salesman 404",
    );
    expectStatus(
      await api("GET", `/admin/salesmen/${ZERO_UUID}?${ctx.periodQ}`, { token: adminToken }),
      404,
      "detail for unknown salesman 404",
    );
    expectStatus(
      await api("GET", `/admin/salesmen/not-a-uuid?${ctx.periodQ}`, { token: adminToken }),
      400,
      "detail invalid uuid 400",
    );

    // Salesman order views.
    const aOrders = await api("GET", `/admin/salesmen/${empA.id}/orders?limit=100`, { token: adminToken });
    expectStatus(aOrders, 200, "admin salesman A orders (assigned view)");
    const aOrderIds = (aOrders.data.orders as any[]).map((o) => Number(o.id)).sort((x, y) => x - y);
    eq(
      aOrderIds.join(","),
      [ctx.orderCod, ctx.orderStripe, ctx.orderQueueA].sort((x, y) => x - y).join(","),
      "A assigned orders exact set",
    );
    const aConf = await api("GET", `/admin/salesmen/${empA.id}/orders?view=confirmations&limit=100`, {
      token: adminToken,
    });
    expectStatus(aConf, 200, "admin salesman A orders (confirmations view)");
    const aConfIds = (aConf.data.orders as any[]).map((o) => Number(o.id)).sort((x, y) => x - y);
    eq(
      aConfIds.join(","),
      [ctx.orderCod, ctx.orderStripe, ctx.orderQueueA].sort((x, y) => x - y).join(","),
      "A confirmed orders exact set",
    );
    const aDelivered = await api("GET", `/admin/salesmen/${empA.id}/orders?status=delivered&limit=100`, {
      token: adminToken,
    });
    expectStatus(aDelivered, 200, "admin salesman A orders filtered delivered");
    eq(
      (aDelivered.data.orders as any[]).map((o) => Number(o.id)).join(","),
      String(ctx.orderCod),
      "A delivered filter exact",
    );
    const bOrders = await api("GET", `/admin/salesmen/${empB.id}/orders?limit=100`, { token: adminToken });
    expectStatus(bOrders, 200, "admin salesman B orders (assigned view)");
    const bOrderIds = (bOrders.data.orders as any[]).map((o) => Number(o.id)).sort((x, y) => x - y);
    eq(
      bOrderIds.join(","),
      [ctx.orderQueueB, ctx.orderAssignB, ctx.orderCancelB].sort((x, y) => x - y).join(","),
      "B assigned orders exact set",
    );
    const bConf = await api("GET", `/admin/salesmen/${empB.id}/orders?view=confirmations&limit=100`, {
      token: adminToken,
    });
    eq(
      (bConf.data.orders as any[]).map((o) => Number(o.id)).join(","),
      String(ctx.orderQueueB),
      "B confirmed view only QueueB",
    );

    // Admin customers views.
    const custA = await api("GET", `/admin/salesmen/customers?salesman_id=${empA.id}`, {
      token: adminToken,
    });
    expectStatus(custA, 200, "admin customers A");
    const custAIds = (custA.data.customers as any[]).map((c: any) => c.customer_user_id).sort();
    eq(
      custAIds.join(","),
      [ctx.custRefA.userId, ctx.custAssistA.userId, ctx.custPendingA.userId].sort().join(","),
      "A attributed customers exact set (incl pending)",
    );
    const custBRes = await api("GET", `/admin/salesmen/customers?salesman_id=${empB.id}`, {
      token: adminToken,
    });
    eq(
      (custBRes.data.customers as any[]).map((c: any) => c.customer_user_id).join(","),
      ctx.custB.userId,
      "B attributed customers exact set",
    );
    const custSearch = await api(
      "GET",
      `/admin/salesmen/customers?salesman_id=${empA.id}&search=${encodeURIComponent(ctx.custRefA.email)}`,
      { token: adminToken },
    );
    eq((custSearch.data.customers as any[]).length, 1, "admin customer search by email");
    eq(custSearch.data.customers[0].customer_user_id, ctx.custRefA.userId, "search matched custRefA");
    const custPeriod = await api(
      "GET",
      `/admin/salesmen/customers?salesman_id=${empA.id}&${ctx.periodQ}`,
      { token: adminToken },
    );
    eq((custPeriod.data.customers as any[]).length, 3, "A customers in period (pending counted by attributed date)");
    const custOld = await api(
      "GET",
      `/admin/salesmen/customers?salesman_id=${empA.id}&from=2025-01-01&to=2025-01-02`,
      { token: adminToken },
    );
    eq((custOld.data.customers as any[]).length, 0, "A customers old period empty");
  });

  await scenario(14, "Concurrent confirmation of a queue order succeeds exactly once", async () => {
    const custToken = ctx.custRefLogin.token;
    await addToCart(custToken);
    const co = await checkout(custToken, ctx.codId);
    expectStatus(co, 201, "race order checkout");
    const raceId = Number(co.data.order.id);
    ctx.orderRace = raceId;
    trackOrder(raceId);
    eq(co.data.order.status, "pending", "race order starts pending");

    const beforeA = await myPerf(tokenA);
    const beforeB = await myPerf(tokenB);
    const [ra, rb] = await Promise.all([
      confirmOrder(tokenA, raceId, "Race A"),
      confirmOrder(tokenB, raceId, "Race B"),
    ]);
    const statuses = [ra.status, rb.status].sort((x, y) => x - y);
    // The winner claims the queue order; the losing salesman is no longer its owner → 403.
    eq(statuses.join(","), "200,403", "exactly one confirmation wins and the loser is denied");
    const aWon = ra.status === 200;
    const winnerToken = aWon ? tokenA : tokenB;
    const winnerEmp = aWon ? empA.id : empB.id;
    const winnerUserId = aWon ? ctx.a.userId : ctx.b.userId;
    ctx.raceWinner = aWon ? "A" : "B";

    const dbOrder = await dbOne<any>(
      "SELECT status, assigned_salesman_employee_id, confirmed_by_employee_id, confirmed_by_user_id, confirmed_at FROM orders WHERE id=$1",
      [raceId],
    );
    eq(dbOrder.status, "confirmed", "race order confirmed");
    eq(dbOrder.assigned_salesman_employee_id, winnerEmp, "race order assigned to winner");
    eq(dbOrder.confirmed_by_employee_id, winnerEmp, "race order confirmed_by winner");
    eq(dbOrder.confirmed_by_user_id, winnerUserId, "race order confirmed_by winner user");
    truthy(dbOrder.confirmed_at, "race order confirmed_at set");

    const hist = await getOrder(winnerToken, raceId);
    expectStatus(hist, 200, "winner reads race order");
    const confirmRows = (hist.data.status_history as any[]).filter((h) => h.to_status === "confirmed");
    eq(confirmRows.length, 1, "exactly one confirmation history row");
    eq(confirmRows[0].changed_by_employee_id, winnerEmp, "history actor is winner");

    const afterA = await myPerf(tokenA);
    const afterB = await myPerf(tokenB);
    const deltaA = afterA.orders.confirmed_orders - beforeA.orders.confirmed_orders;
    const deltaB = afterB.orders.confirmed_orders - beforeB.orders.confirmed_orders;
    if (aWon) {
      eq(deltaA, 1, "A confirmed delta +1");
      eq(deltaB, 0, "B confirmed delta 0");
      eq(afterA.orders.confirmed_from_queue - beforeA.orders.confirmed_from_queue, 1, "A queue delta +1");
    } else {
      eq(deltaB, 1, "B confirmed delta +1");
      eq(deltaA, 0, "A confirmed delta 0");
      eq(afterB.orders.confirmed_from_queue - beforeB.orders.confirmed_from_queue, 1, "B queue delta +1");
    }
    const loserToken = aWon ? tokenB : tokenA;
    expectStatus(await getOrder(loserToken, raceId), 404, "loser cannot see the claimed order");
  });

  await scenario(15, "Endpoint validation and customer-role boundaries", async () => {
    expectStatus(await api("GET", "/salesman/performance?from=bad", { token: tokenA }), 400, "invalid date rejected");
    expectStatus(
      await api("GET", "/salesman/performance?from=2026-12-31&to=2026-01-01", { token: tokenA }),
      400,
      "from > to rejected",
    );
    expectStatus(
      await api("GET", "/salesman/performance?from=2024-01-01&to=2026-01-01", { token: tokenA }),
      400,
      "period > 366 days rejected",
    );
    expectStatus(await api("GET", "/salesman/dashboard?from=bad", { token: tokenA }), 400, "dashboard invalid date rejected");
    expectStatus(await api("GET", "/salesman/customers?from=bad", { token: tokenA }), 400, "customers invalid date rejected");
    expectStatus(await api("GET", "/admin/salesmen?from=bad", { token: adminToken }), 400, "leaderboard invalid date rejected");
    expectStatus(
      await api("GET", "/admin/salesmen/leaderboard?from=2026-12-31&to=2026-01-01", { token: adminToken }),
      400,
      "leaderboard from > to rejected",
    );
    expectStatus(
      await api("POST", "/admin/salesmen/not-a-uuid/assign", { token: adminToken }),
      400,
      "assign invalid employee uuid 400",
    );
    expectStatus(
      await api("DELETE", "/admin/salesmen/not-a-uuid", { token: adminToken }),
      400,
      "remove invalid employee uuid 400",
    );
    expectStatus(
      await api("POST", `/admin/salesmen/${ctx.custRefA.userId}/assign`, { token: adminToken }),
      404,
      "assign non-employee user id 404",
    );
    expectStatus(await assignOrder(adminToken, 999999999, empA.id), 404, "assign unknown order 404");
    expectStatus(await confirmOrder(adminToken, 999999999), 404, "confirm unknown order 404");
    expectStatus(await updateOrderStatus(adminToken, 999999999, "cancelled"), 404, "status unknown order 404");
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: adminToken,
        body: {
          salesman_employee_id: empC.id,
          customer_user_id: ctx.custRefA.userId,
          note: "x",
          follow_up_at: `${ctx.tomorrow}T10:00:00+06:00`,
        },
      }),
      404,
      "admin follow-up for non-salesman target 404",
    );

    // Customer accounts never gain staff/salesman access.
    const custToken = ctx.custRefLogin.token;
    expectStatus(await api("GET", "/salesman/me", { token: custToken }), 403, "customer denied /salesman/me");
    expectStatus(await api("GET", "/salesman/customers", { token: custToken }), 403, "customer denied /salesman/customers");
    expectStatus(
      await api("GET", "/salesman/performance", { token: custToken }),
      403,
      "customer denied /salesman/performance",
    );
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: custToken,
        body: {
          customer_user_id: ctx.custRefA.userId,
          note: "x",
          follow_up_at: `${ctx.tomorrow}T10:00:00+06:00`,
        },
      }),
      403,
      "customer denied creating follow-ups",
    );
    expectStatus(
      await api("POST", "/salesman/customers/assisted", {
        token: custToken,
        body: { full_name: "Nope", email: em("cust.nope"), password: PASSWORD },
      }),
      403,
      "customer denied assisted registration",
    );
    expectStatus(
      await api("PATCH", `/salesman/followups/${ctx.fuFuture.id}`, {
        token: custToken,
        body: { note: "nope" },
      }),
      403,
      "customer denied follow-up update",
    );
    expectStatus(await api("GET", "/admin/salesmen", { token: custToken }), 403, "customer denied admin salesmen");
    expectStatus(
      await api("GET", "/admin/salesmen/directory", { token: custToken }),
      403,
      "customer denied admin directory",
    );
  });

  await scenario(16, "Removing salesmen revokes assigned permissions while preserving history", async () => {
    const beforeA = await dbOne<any>(
      `SELECT
         (SELECT COUNT(*)::int FROM customer_attributions WHERE salesman_employee_id = $1) AS attributions,
         (SELECT COUNT(*)::int FROM salesman_followups WHERE salesman_employee_id = $1) AS followups,
         (SELECT COUNT(*)::int FROM orders WHERE assigned_salesman_employee_id = $1) AS assigned_orders,
         (SELECT COUNT(*)::int FROM orders WHERE confirmed_by_employee_id = $1) AS confirmed_orders`,
      [empA.id],
    );
    eq(beforeA.attributions, 3, "A attributions before removal");
    eq(beforeA.followups, 4, "A follow-ups before removal");
    const expectedAConfirmed = 3 + (ctx.raceWinner === "A" ? 1 : 0);
    eq(beforeA.confirmed_orders, expectedAConfirmed, "A confirmed orders before removal");
    eq(beforeA.assigned_orders, expectedAConfirmed, "A assigned orders before removal");
    const beforeB = await dbOne<any>(
      `SELECT
         (SELECT COUNT(*)::int FROM orders WHERE assigned_salesman_employee_id = $1) AS assigned_orders,
         (SELECT COUNT(*)::int FROM orders WHERE confirmed_by_employee_id = $1) AS confirmed_orders`,
      [empB.id],
    );
    const expectedBAssigned = 3 + (ctx.raceWinner === "B" ? 1 : 0);
    const expectedBConfirmed = 1 + (ctx.raceWinner === "B" ? 1 : 0);
    eq(beforeB.assigned_orders, expectedBAssigned, "B assigned orders before removal");
    eq(beforeB.confirmed_orders, expectedBConfirmed, "B confirmed orders before removal");

    // --- Remove A (pre-existing orders.view; assignment added orders.update + salesman) ---
    let res = await api("DELETE", `/admin/salesmen/${empA.id}`, { token: adminToken });
    expectStatus(res, 200, "remove A salesman responsibility");
    eq(res.data.profile.is_salesman, false, "A profile is_salesman false");
    const empRowA = await dbOne<any>(
      "SELECT is_salesman, salesman_assigned_at, salesman_assigned_by, salesman_referral_code, salesman_orders_access_granted, salesman_orders_update_access_granted FROM employees WHERE id=$1",
      [empA.id],
    );
    eq(empRowA.is_salesman, false, "DB A is_salesman false");
    eq(empRowA.salesman_assigned_at, null, "DB A assigned_at cleared");
    eq(empRowA.salesman_assigned_by, null, "DB A assigned_by cleared");
    eq(empRowA.salesman_referral_code, ctx.codeA, "DB A referral code retained for history");
    eq(empRowA.salesman_orders_access_granted, false, "DB A access flag cleared");
    eq(empRowA.salesman_orders_update_access_granted, false, "DB A update flag cleared");

    const permsA = permMap((await me(tokenA)).permissions);
    eq(permsA.salesman, undefined, "A salesman permission removed");
    eq(permsA.orders?.view, true, "A pre-existing orders.view preserved");
    eq(permsA.orders?.update, false, "A assignment-granted orders.update revoked");

    for (const path of [
      "/salesman/me",
      "/salesman/dashboard",
      "/salesman/performance",
      "/salesman/customers",
      "/salesman/followups",
    ]) {
      expectStatus(await api("GET", path, { token: tokenA }), 403, `removed A denied ${path}`);
    }
    expectStatus(
      await api("POST", "/salesman/followups", {
        token: tokenA,
        body: {
          customer_user_id: ctx.custRefA.userId,
          note: "x",
          follow_up_at: `${ctx.tomorrow}T10:00:00+06:00`,
        },
      }),
      403,
      "removed A cannot create follow-up",
    );
    expectStatus(
      await api("PATCH", `/salesman/followups/${ctx.fuFuture.id}`, {
        token: tokenA,
        body: { note: "after removal" },
      }),
      403,
      "removed A cannot edit follow-up",
    );
    expectStatus(
      await api("POST", "/salesman/customers/assisted", {
        token: tokenA,
        body: { full_name: "After Removal", email: em("cust.after"), password: PASSWORD },
      }),
      403,
      "removed A cannot assisted-register",
    );
    expectStatus(await confirmOrder(tokenA, ctx.orderAssignB), 403, "removed A cannot confirm");
    expectStatus(await updateOrderStatus(tokenA, ctx.orderStripe, "delivered"), 403, "removed A cannot update status");

    const listRemoved = await listOrders(tokenA, "limit=100");
    expectStatus(listRemoved, 200, "removed A keeps orders.view list access");
    const removedListIds = orderIdList(listRemoved);
    includesAll(
      removedListIds,
      [ctx.orderCod, ctx.orderStripe, ctx.orderQueueA],
      "removed A still sees own historical orders",
    );
    excludesAll(removedListIds, [ctx.orderAssignB, ctx.orderCancelB], "removed A cannot see B orders");

    const regAfter = await registerCustomer(em("cust.after.code"), "After Removal Code", ctx.codeA);
    expectStatus(regAfter, 400, "removed salesman referral code rejected");
    eq(
      await dbOne("SELECT id FROM users WHERE lower(email)=lower($1)", [em("cust.after.code")]),
      undefined,
      "no user created for inactive referral code",
    );

    const afterA = await dbOne<any>(
      `SELECT
         (SELECT COUNT(*)::int FROM customer_attributions WHERE salesman_employee_id = $1) AS attributions,
         (SELECT COUNT(*)::int FROM salesman_followups WHERE salesman_employee_id = $1) AS followups,
         (SELECT COUNT(*)::int FROM orders WHERE assigned_salesman_employee_id = $1) AS assigned_orders,
         (SELECT COUNT(*)::int FROM orders WHERE confirmed_by_employee_id = $1) AS confirmed_orders`,
      [empA.id],
    );
    eq(afterA.attributions, beforeA.attributions, "A attributions preserved");
    eq(afterA.followups, beforeA.followups, "A follow-ups preserved");
    eq(afterA.assigned_orders, beforeA.assigned_orders, "A assigned orders preserved");
    eq(afterA.confirmed_orders, beforeA.confirmed_orders, "A confirmed orders preserved");

    const adminCustA = await api("GET", `/admin/salesmen/customers?salesman_id=${empA.id}`, {
      token: adminToken,
    });
    expectStatus(adminCustA, 200, "admin customers for removed A readable");
    eq((adminCustA.data.customers as any[]).length, 3, "removed A customers preserved");
    const adminFuA = await api("GET", `/admin/salesmen/followups?salesman_id=${empA.id}`, {
      token: adminToken,
    });
    expectStatus(adminFuA, 200, "admin follow-ups for removed A readable");
    eq((adminFuA.data.followups as any[]).length, 4, "removed A follow-ups preserved");
    const adminOrdA = await api("GET", `/admin/salesmen/${empA.id}/orders?limit=100`, {
      token: adminToken,
    });
    expectStatus(adminOrdA, 200, "admin orders for removed A readable");
    eq((adminOrdA.data.orders as any[]).length, beforeA.assigned_orders, "removed A orders preserved");
    expectStatus(
      await api("GET", `/admin/salesmen/${empA.id}?${ctx.periodQ}`, { token: adminToken }),
      404,
      "admin detail for removed A 404",
    );

    const lb = await api("GET", `/admin/salesmen?${ctx.periodQ}`, { token: adminToken });
    const lbIds = (lb.data.leaderboard as any[]).map((r) => r.salesman.id);
    includesAll(lbIds, [empB.id], "leaderboard keeps B");
    excludesAll(lbIds, [empA.id, empC.id], "leaderboard excludes removed A and non-salesman C");
    const dir = await api("GET", "/admin/salesmen/directory", { token: adminToken });
    excludesAll((dir.data.salesmen as any[]).map((s) => s.id), [empA.id], "directory excludes removed A");
    const cand = await api("GET", "/admin/salesmen/candidates", { token: adminToken });
    const candA = (cand.data.employees as any[]).find((e) => e.id === empA.id);
    eq(candA.is_salesman, false, "candidates shows A not salesman after removal");

    // Re-designating A restores the same code and the permissions the assignment grants.
    res = await api("POST", `/admin/salesmen/${empA.id}/assign`, { token: adminToken });
    expectStatus(res, 200, "re-assign A after removal");
    eq(res.data.referral_code, ctx.codeA, "referral code stable across re-designation");
    eq(res.data.profile.is_salesman, true, "re-assigned is_salesman");
    const permsARe = permMap((await me(tokenA)).permissions);
    eq(permsARe.salesman?.view, true, "re-assigned A has salesman.view");
    eq(permsARe.orders?.view, true, "re-assigned A keeps orders.view");
    eq(permsARe.orders?.update, true, "re-assigned A regains orders.update");
    expectStatus(await api("GET", "/salesman/me", { token: tokenA }), 200, "re-assigned A can enter workspace");

    // Remove A again for final state.
    res = await api("DELETE", `/admin/salesmen/${empA.id}`, { token: adminToken });
    expectStatus(res, 200, "remove A again");
    eq(res.data.profile.is_salesman, false, "A removed again");
    const permsAFinal = permMap((await me(tokenA)).permissions);
    eq(permsAFinal.salesman, undefined, "final A no salesman");
    eq(permsAFinal.orders?.view, true, "final A orders.view preserved");
    eq(permsAFinal.orders?.update, false, "final A orders.update revoked again");
    expectStatus(await api("GET", "/salesman/me", { token: tokenA }), 403, "final A workspace denied");

    res = await api("DELETE", `/admin/salesmen/${empA.id}`, { token: adminToken });
    expectStatus(res, 200, "repeat removal is idempotent");
    eq(res.data.profile.is_salesman, false, "repeat removal stays false");

    // --- Remove B (orders access was granted only by assignment) ---
    res = await api("DELETE", `/admin/salesmen/${empB.id}`, { token: adminToken });
    expectStatus(res, 200, "remove B salesman responsibility");
    const permsB = permMap((await me(tokenB)).permissions);
    eq(permsB.salesman, undefined, "B salesman permission removed");
    eq(permsB.orders, undefined, "B assignment-granted orders module removed entirely");
    eq(permsB.products?.view, true, "B pre-existing products.view preserved");
    eq(permsB.categories?.view, true, "B pre-existing categories.view preserved");
    expectStatus(await api("GET", "/salesman/me", { token: tokenB }), 403, "removed B workspace denied");
    expectStatus(await listOrders(tokenB), 403, "removed B list denied");
    expectStatus(await confirmOrder(tokenB, ctx.orderAssignB), 403, "removed B confirm denied");
    const custBView = await api("GET", `/admin/salesmen/customers?salesman_id=${empB.id}`, {
      token: adminToken,
    });
    expectStatus(custBView, 200, "admin customers for removed B readable");
    eq((custBView.data.customers as any[]).length, 1, "B customer attribution preserved");
    const fuBView = await api("GET", `/admin/salesmen/followups?salesman_id=${empB.id}`, {
      token: adminToken,
    });
    eq((fuBView.data.followups as any[]).length, 1, "B follow-up preserved");
    expectStatus(
      await api("GET", `/admin/salesmen/${empB.id}?${ctx.periodQ}`, { token: adminToken }),
      404,
      "admin detail for removed B 404",
    );
    const dbBOrders = await dbOne<any>(
      "SELECT COUNT(*)::int AS c FROM orders WHERE assigned_salesman_employee_id = $1",
      [empB.id],
    );
    eq(dbBOrders.c, expectedBAssigned, "B assigned orders preserved");
  });

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\nE2E summary: ${results.length - failed.length}/${results.length} scenarios passed.` +
      (failed.length ? ` Failed: ${failed.map((f) => `[${f.id}]`).join(", ")}` : ""),
  );
  if (failed.length) {
    for (const f of failed) {
      console.log(`\nFAILED [${f.id}] ${f.name}\n${f.error}`);
    }
    process.exitCode = 1;
  }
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

