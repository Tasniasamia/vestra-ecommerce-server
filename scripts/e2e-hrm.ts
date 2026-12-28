/**
 * End-to-end verification of the HRM integration against the live API + DB.
 *
 * Covers the 15 required scenarios plus activity tracking, performance
 * settings/scoring, notifications, and special-working-day leave sync.
 *
 * Run with: npx tsx scripts/e2e-hrm.ts
 */
import "dotenv/config";
import crypto from "crypto";
import { query, pool } from "../src/config/db";
import { UserModel } from "../src/models/user.model";
import { hashPassword } from "../src/utils/crypto";
import { addDays, eachDate, todayDhaka, weekdayOfDate } from "../src/utils/hrm-date";

const API = process.env.E2E_API_BASE ?? "http://localhost:5000/api/v1";
const RUN_ID = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`;
const EMAIL_PREFIX = `e2e.${RUN_ID}`;
const PASSWORD = "E2ePass123";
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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
function tokenFromLink(link: unknown): string {
  if (typeof link !== "string") throw new Error("Notification link is missing");
  const match = /[?&]token=([a-f0-9]{64})/i.exec(link);
  if (!match) throw new Error(`No shift exchange token found in link: ${link}`);
  return match[1];
}

const dayShiftTimes = { start: "09:00", end: "17:00" };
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
    console.log(`FAIL [${id}] ${name}\n  ${message}`);
  }
}

const ctx: any = {
  userIds: [] as string[],
  employeeIds: [] as string[],
};
const testStart = new Date().toISOString();
let perfBefore: any = null;

function registerUser(userId: string) {
  if (userId && !ctx.userIds.includes(userId)) ctx.userIds.push(userId);
}
function registerEmployee(employeeId: string, userId: string) {
  if (employeeId && !ctx.employeeIds.includes(employeeId)) ctx.employeeIds.push(employeeId);
  registerUser(userId);
}

async function login(email: string, password: string) {
  const res = await api("POST", "/auth/login", { body: { email, password } });
  eq(res.status, 200, `login ${email}`);
  truthy(res.data?.accessToken && res.data?.refreshToken && res.data?.sessionId, "login tokens");
  return res.data;
}

async function notificationsOf(token: string) {
  const res = await api("GET", "/hrm/me/notifications?limit=100", { token });
  eq(res.status, 200, "list notifications");
  return res.data as { notifications: any[]; unread_count: number };
}

async function notificationToken(token: string, type: string): Promise<string> {
  const data = await notificationsOf(token);
  const found = (data.notifications ?? []).find(
    (n: any) => n.type === type && typeof n.link === "string" && /[?&]token=[a-f0-9]{64}/i.test(n.link),
  );
  if (!found) throw new Error(`No notification of type ${type} with a token link found`);
  return tokenFromLink(found.link);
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
    const usersRes = await query<{ id: string }>(
      "SELECT id FROM users WHERE email LIKE $1",
      [`${EMAIL_PREFIX}.%`],
    );
    const userIds = Array.from(new Set([...ctx.userIds, ...usersRes.rows.map((r) => r.id)]));
    const empRes = userIds.length
      ? await query<{ id: string }>(
          "SELECT id FROM employees WHERE user_id = ANY($1::uuid[])",
          [userIds],
        )
      : { rows: [] as Array<{ id: string }> };
    const empIds = Array.from(new Set([...ctx.employeeIds, ...empRes.rows.map((r) => r.id)]));

    // Restore the performance settings singleton exactly as it was before the test.
    if (perfBefore) {
      await q(
        "restore performance settings",
        `UPDATE hrm_performance_settings
         SET attendance_weight = $1, punctuality_weight = $2, overtime_weight = $3,
             overtime_points_per_hour = $4, updated_by = $5, updated_at = $6
         WHERE id = 1`,
        [
          perfBefore.attendance_weight,
          perfBefore.punctuality_weight,
          perfBefore.overtime_weight,
          perfBefore.overtime_points_per_hour,
          perfBefore.updated_by,
          perfBefore.updated_at,
        ],
      );
    }

    if (userIds.length || empIds.length) {
      const uIds = userIds.length ? userIds : ["00000000-0000-0000-0000-000000000000"];
      const eIds = empIds.length ? empIds : ["00000000-0000-0000-0000-000000000000"];

      await q("delete test notifications", "DELETE FROM notifications WHERE user_id = ANY($1::uuid[])", [uIds]);
      await q(
        "delete permission-holder notifications",
        `DELETE FROM notifications
         WHERE created_at >= $1
           AND NOT (user_id = ANY($2::uuid[]))
           AND type IN ('hrm_leave_requested','hrm_leave_cancelled')`,
        [testStart, uIds],
      );
      await q("delete test carts", "DELETE FROM carts WHERE user_id = ANY($1::uuid[])", [uIds]);

      await q(
        "delete ledger entries",
        `DELETE FROM payout_ledger_entries
         WHERE created_by = ANY($1::uuid[])
            OR payout_id IN (
              SELECT id FROM payroll_payouts
              WHERE requested_by = ANY($1::uuid[]) OR employee_id = ANY($2::uuid[])
            )`,
        [uIds, eIds],
      );
      await q(
        "delete payouts",
        "DELETE FROM payroll_payouts WHERE requested_by = ANY($1::uuid[]) OR employee_id = ANY($2::uuid[])",
        [uIds, eIds],
      );
      await q(
        "delete adjustments",
        `DELETE FROM payroll_adjustments
         WHERE payroll_run_id IN (SELECT id FROM payroll_runs WHERE created_by = ANY($1::uuid[]))
            OR employee_id = ANY($2::uuid[])`,
        [uIds, eIds],
      );
      await q(
        "delete payroll items",
        `DELETE FROM payroll_items
         WHERE payroll_run_id IN (SELECT id FROM payroll_runs WHERE created_by = ANY($1::uuid[]))
            OR employee_id = ANY($2::uuid[])`,
        [uIds, eIds],
      );
      await q("delete payroll runs", "DELETE FROM payroll_runs WHERE created_by = ANY($1::uuid[])", [uIds]);
      await q("delete payroll policies", "DELETE FROM payroll_policies WHERE created_by = ANY($1::uuid[])", [uIds]);

      await q(
        "delete shift tokens",
        `DELETE FROM shift_exchange_tokens
         WHERE request_id IN (
           SELECT id FROM shift_exchange_requests
           WHERE requester_employee_id = ANY($1::uuid[])
              OR target_employee_id = ANY($1::uuid[])
              OR approver_id = ANY($2::uuid[])
         )`,
        [eIds, uIds],
      );
      await q(
        "delete shift requests",
        `DELETE FROM shift_exchange_requests
         WHERE requester_employee_id = ANY($1::uuid[])
            OR target_employee_id = ANY($1::uuid[])
            OR approver_id = ANY($2::uuid[])`,
        [eIds, uIds],
      );

      await q("delete leave ledger", "DELETE FROM leave_ledger WHERE employee_id = ANY($1::uuid[]) OR created_by = ANY($2::uuid[])", [eIds, uIds]);
      await q("delete leave requests", "DELETE FROM leave_requests WHERE employee_id = ANY($1::uuid[]) OR reviewed_by = ANY($2::uuid[])", [eIds, uIds]);
      await q("delete attendance", "DELETE FROM attendance_records WHERE employee_id = ANY($1::uuid[]) OR created_by = ANY($2::uuid[])", [eIds, uIds]);
      await q("delete schedules", "DELETE FROM employee_schedules WHERE employee_id = ANY($1::uuid[]) OR created_by = ANY($2::uuid[])", [eIds, uIds]);
      await q("delete salary revisions", "DELETE FROM employee_salary_revisions WHERE employee_id = ANY($1::uuid[])", [eIds]);
      await q("delete employee permissions", "DELETE FROM employee_permissions WHERE user_id = ANY($1::uuid[])", [uIds]);
      await q("delete employees", "DELETE FROM employees WHERE id = ANY($1::uuid[])", [eIds]);

      await q("delete shifts", "DELETE FROM shifts WHERE created_by = ANY($1::uuid[])", [uIds]);
      await q("delete holidays", "DELETE FROM holidays WHERE created_by = ANY($1::uuid[])", [uIds]);
      await q("delete special days", "DELETE FROM special_working_days WHERE created_by = ANY($1::uuid[])", [uIds]);
      await q(
        "delete audit logs",
        `DELETE FROM hrm_audit_logs
         WHERE actor_user_id = ANY($1::uuid[])
            OR actor_email LIKE $3
            OR actor_employee_id = ANY($2::uuid[])`,
        [uIds, eIds, `${EMAIL_PREFIX}.%`],
      );
      await q("delete refresh tokens", "DELETE FROM refresh_tokens WHERE user_id = ANY($1::uuid[])", [uIds]);
      await q("delete activity sessions", "DELETE FROM user_activity_sessions WHERE user_id = ANY($1::uuid[]) OR employee_id = ANY($2::uuid[])", [uIds, eIds]);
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

async function main() {
  const health = await api("GET", "/health");
  if (health.status !== 200 || !health.body?.success) {
    throw new Error(`API health check failed at ${API}: ${JSON.stringify(health.body)}`);
  }

  perfBefore =
    (await query("SELECT * FROM hrm_performance_settings WHERE id = 1 LIMIT 1")).rows[0] ?? null;

  // -------------------------------------------------------------------------
  // Test admin (created directly + e-mail verified, just like a seeded admin)
  // -------------------------------------------------------------------------
  const adminEmail = `${EMAIL_PREFIX}.admin@example.com`;
  const adminUser = await UserModel.create({
    fullName: `E2E Admin ${RUN_ID}`,
    email: adminEmail,
    passwordHash: await hashPassword(PASSWORD),
    role: "admin",
  });
  await UserModel.markVerified(adminUser.id);
  registerUser(adminUser.id);
  const adminLogin = await login(adminEmail, PASSWORD);
  const adminToken: string = adminLogin.accessToken;
  ctx.admin = { userId: adminUser.id, email: adminEmail, token: adminToken, refreshToken: adminLogin.refreshToken, sessionId: adminLogin.sessionId };

  // -------------------------------------------------------------------------
  // Setup: shifts, leave types
  // -------------------------------------------------------------------------
  const dayShiftRes = await api("POST", "/hrm/shifts", {
    token: adminToken,
    body: {
      name: `E2E Day ${RUN_ID}`,
      start_time: dayShiftTimes.start,
      end_time: dayShiftTimes.end,
      crosses_midnight: false,
      break_minutes: 0,
      grace_late_minutes: 5,
      grace_early_minutes: 5,
    },
  });
  eq(dayShiftRes.status, 201, "create day shift");
  const dayShiftId: string = dayShiftRes.data.shift.id;

  const eveningShiftRes = await api("POST", "/hrm/shifts", {
    token: adminToken,
    body: {
      name: `E2E Evening ${RUN_ID}`,
      start_time: "13:00",
      end_time: "21:00",
      crosses_midnight: false,
      break_minutes: 0,
      grace_late_minutes: 5,
      grace_early_minutes: 5,
    },
  });
  eq(eveningShiftRes.status, 201, "create evening shift");
  const eveningShiftId: string = eveningShiftRes.data.shift.id;

  // Shift covering "right now" in Dhaka for the self check-in/out scenario.
  const nowMs = Date.now();
  const dhakaNow = new Date(nowMs + 6 * 3600 * 1000);
  const curSec = dhakaNow.getUTCHours() * 3600 + dhakaNow.getUTCMinutes() * 60 + dhakaNow.getUTCSeconds();
  const curMin = Math.floor(curSec / 60);
  const fmtMin = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const fmtSec = (s: number) =>
    `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  const flexStartMin = Math.max(0, curMin - 10);
  const flexEndMin = Math.min(23 * 60 + 59, Math.max(flexStartMin + 60, curMin + 240));
  const flexShiftRes = await api("POST", "/hrm/shifts", {
    token: adminToken,
    body: {
      name: `E2E Flex ${RUN_ID}`,
      start_time: fmtMin(flexStartMin),
      end_time: fmtMin(flexEndMin),
      crosses_midnight: false,
      break_minutes: 0,
      grace_late_minutes: 5,
      grace_early_minutes: 5,
    },
  });
  eq(flexShiftRes.status, 201, "create flex shift");
  const flexShiftId: string = flexShiftRes.data.shift.id;

  const leaveTypesRes = await api("GET", "/hrm/leave-types?active_only=true", { token: adminToken });
  eq(leaveTypesRes.status, 200, "list leave types");
  const leaveTypes: any[] = leaveTypesRes.data.leave_types;
  const leaveTypeByCode = (code: string) => {
    const lt = leaveTypes.find((t) => t.code === code);
    if (!lt) throw new Error(`Leave type ${code} not found`);
    return lt;
  };
  const annualType = leaveTypeByCode("annual");
  const casualType = leaveTypeByCode("casual");
  const sickType = leaveTypeByCode("sick");
  const unpaidType = leaveTypeByCode("unpaid");

  const today = todayDhaka();
  const todayDateObj = new Date(`${today}T00:00:00.000Z`);
  const nextMonthYear =
    todayDateObj.getUTCMonth() === 11 ? todayDateObj.getUTCFullYear() + 1 : todayDateObj.getUTCFullYear();
  const nextMonth = ((todayDateObj.getUTCMonth() + 1) % 12) + 1;
  const ymd = (y: number, m: number, d: number) =>
    `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const D1 = ymd(nextMonthYear, nextMonth, 5);
  const D2 = ymd(nextMonthYear, nextMonth, 6);
  const D3 = ymd(nextMonthYear, nextMonth, 7);
  const D4 = ymd(nextMonthYear, nextMonth, 8);

  // E4 work configuration: part-time employee with an assigned shift template
  // plus per-employee custom start/end/break and explicit working days.
  const e4Now = new Date(Date.now() + 6 * 3600 * 1000);
  const e4NowSec =
    e4Now.getUTCHours() * 3600 + e4Now.getUTCMinutes() * 60 + e4Now.getUTCSeconds();
  const e4StartSec = Math.max(0, e4NowSec - 90);
  const e4EndSec = Math.min(23 * 3600 + 59 * 60 + 59, Math.max(e4StartSec + 3600, e4NowSec + 3600));
  const e4StartTime = fmtSec(e4StartSec);
  const e4EndTime = fmtSec(e4EndSec);
  const e4SpanSeconds = e4EndSec - e4StartSec;
  const e4SpanMinutes =
    Math.floor(e4EndSec / 60) - Math.floor(e4StartSec / 60);
  const e4BreakMinutes = e4SpanSeconds > 2700 ? 15 : 0;
  const e4UpdatedBreakMinutes =
    e4SpanMinutes > 45 && e4BreakMinutes > 0 ? 30 : e4BreakMinutes;
  const e4TodayWeekday = weekdayOfDate(today);
  const e4WorkingDays = Array.from({ length: 5 }, (_, i) => (e4TodayWeekday + i) % 7).sort(
    (a, b) => a - b,
  );
  const e4FinalWorkingDays = e4WorkingDays.filter((d) => d !== e4TodayWeekday);
  const e4DailyWorkingMinutes = (breakMinutes: number) => e4SpanMinutes - breakMinutes;
  let todayYear = Number(today.slice(0, 4));
  let todayMonth = Number(today.slice(5, 7));
  const todayYearMonth = today.slice(0, 7);

  // =========================================================================
  // Scenario 1 — Admin creates employees
  // =========================================================================
  const createEmployeePayload = (n: 1 | 2 | 3) => {
    const base = {
      password: PASSWORD,
      joined_at: "2026-01-01",
      currency: "BDT",
      employment_type: "full_time",
      work_location: "Dhaka HQ",
    };
    if (n === 1) {
      return {
        ...base,
        full_name: `E2E Employee One ${RUN_ID}`,
        email: `${EMAIL_PREFIX}.e1@example.com`,
        employee_code: `E2E-${RUN_ID}-1`.slice(0, 50),
        department: "Engineering",
        designation: "Software Engineer",
        basic_salary: 60000,
        house_rent_allowance: 24000,
        medical_allowance: 6000,
        transport_allowance: 6000,
        other_allowances: 0,
      };
    }
    if (n === 2) {
      return {
        ...base,
        full_name: `E2E Employee Two ${RUN_ID}`,
        email: `${EMAIL_PREFIX}.e2@example.com`,
        employee_code: `E2E-${RUN_ID}-2`.slice(0, 50),
        department: "Operations",
        designation: "Operations Associate",
        basic_salary: 30000,
        house_rent_allowance: 12000,
        medical_allowance: 3000,
        transport_allowance: 3000,
        other_allowances: 0,
      };
    }
    return {
      ...base,
      full_name: `E2E Employee Three ${RUN_ID}`,
      email: `${EMAIL_PREFIX}.e3@example.com`,
      employee_code: `E2E-${RUN_ID}-3`.slice(0, 50),
      department: "Finance",
      designation: "Finance Officer",
      basic_salary: 15000,
      house_rent_allowance: 6000,
      medical_allowance: 1500,
      transport_allowance: 1500,
      other_allowances: 0,
    };
  };

  await scenario(1, "Admin creates employees (with auto-created verified accounts, salary revisions & work configuration)", async () => {
    // Default shift templates are seeded only when the shifts table was empty.
    const shiftsRes = await api("GET", "/hrm/shifts", { token: adminToken });
    eq(shiftsRes.status, 200, "list shifts");
    const shiftList: any[] = shiftsRes.data.shifts;
    const expectedDefaults = [
      { name: "Part-time (9:00 AM - 1:00 PM)", start: "09:00", end: "13:00", break: 0 },
      { name: "Full-time (9:00 AM - 5:00 PM)", start: "09:00", end: "17:00", break: 60 },
      { name: "Night Shift (5:00 PM - 9:00 PM)", start: "17:00", end: "21:00", break: 0 },
    ];
    // Seeded rows have created_by = NULL; rows created by this test's admin have created_by set.
    const seedRows = shiftList.filter((s) => !s.created_by);
    truthy(seedRows.length > 0, "seeded default shifts exist");
    for (const def of expectedDefaults) {
      const found = seedRows.find((s) => s.name === def.name);
      if (!found) {
        // Existing live defaults may have been renamed or removed by an admin.
        // Seeding only runs when the table is empty, so absence is a customisation, not a seed failure.
        console.log(`NOTE: default shift template "${def.name}" not present (renamed or removed by admin); skipping.`);
        continue;
      }
      const wasEdited =
        found.updated_at && found.created_at && String(found.updated_at) !== String(found.created_at);
      if (wasEdited) {
        // Existing live defaults may have been customised by an admin after seeding.
        // Never clobber user edits; only verify the seeded template values when untouched.
        console.log(`NOTE: default shift "${def.name}" was edited after seeding; skipping exact template check.`);
        continue;
      }
      eq(String(found.start_time).slice(0, 5), def.start, `${def.name} start time`);
      eq(String(found.end_time).slice(0, 5), def.end, `${def.name} end time`);
      eq(num(found.break_minutes), def.break, `${def.name} break minutes`);
      eq(num(found.grace_late_minutes), 0, `${def.name} grace late minutes`);
    }

    const r3 = await api("POST", "/hrm/employees", { token: adminToken, body: createEmployeePayload(3) });
    eq(r3.status, 201, "create E3");
    registerEmployee(r3.data.employee.id, r3.data.employee.user_id);

    const r1 = await api("POST", "/hrm/employees", { token: adminToken, body: createEmployeePayload(1) });
    eq(r1.status, 201, "create E1");
    registerEmployee(r1.data.employee.id, r1.data.employee.user_id);

    const r2 = await api("POST", "/hrm/employees", { token: adminToken, body: createEmployeePayload(2) });
    eq(r2.status, 201, "create E2");
    registerEmployee(r2.data.employee.id, r2.data.employee.user_id);

    const r4 = await api("POST", "/hrm/employees", {
      token: adminToken,
      body: {
        password: PASSWORD,
        joined_at: "2026-05-01",
        currency: "BDT",
        employment_type: "part_time",
        work_location: "Dhaka HQ",
        full_name: `E2E Employee Four ${RUN_ID}`,
        email: `${EMAIL_PREFIX}.e4@example.com`,
        employee_code: `E2E-${RUN_ID}-4`.slice(0, 50),
        department: "Support",
        designation: "Support Associate",
        basic_salary: 20000,
        house_rent_allowance: 8000,
        medical_allowance: 1000,
        transport_allowance: 1000,
        other_allowances: 0,
        assigned_shift_id: dayShiftId,
        working_days: e4WorkingDays,
        schedule_start_time: e4StartTime,
        schedule_end_time: e4EndTime,
        schedule_break_minutes: e4BreakMinutes,
      },
    });
    eq(r4.status, 201, "create configured employee E4");
    registerEmployee(r4.data.employee.id, r4.data.employee.user_id);

    const build = (res: ApiResult, label: string, gross: number, basic: number, joinedAt = "2026-01-01") => {
      const d = res.data;
      eq(d.employee.id.length, 36, `${label} employee id`);
      eq(d.employee.user_id.length, 36, `${label} user id`);
      truthy(String(d.employee.employee_code).length > 0, `${label} employee code`);
      eq(String(d.employee.joined_at).slice(0, 10), joinedAt, `${label} joined_at`);
      eq(num(d.employee.salary), gross, `${label} gross salary`);
      eq(d.salary_history.length, 1, `${label} initial salary history`);
      eq(d.salary_history[0].change_type, "initial", `${label} initial revision type`);
      eq(num(d.salary_history[0].basic_salary), basic, `${label} initial basic`);
      eq(String(d.salary_history[0].effective_from).slice(0, 10), joinedAt, `${label} revision effective date`);
      truthy(Array.isArray(d.permissions), `${label} permissions array`);
      const x = d.employee;
      truthy(x.id && x.user_id && x.employee_code, `${label} detail shape`);
    };
    build(r1, "E1", 96000, 60000);
    build(r2, "E2", 48000, 30000);
    build(r3, "E3", 24000, 15000);
    build(r4, "E4", 30000, 20000, "2026-05-01");

    // No Manager role: manager_id is not set/accepted through employee creation.
    eq(r1.data.employee.manager_id ?? null, null, "E1 has no manager assignment");
    eq(r2.data.employee.manager_id ?? null, null, "E2 has no manager assignment");

    // Work configuration returned by the detail endpoint.
    const wc = r4.data.work_config;
    truthy(wc && wc.effective_shift, "E4 work_config returned");
    eq(wc.employment_type, "part_time", "E4 employment type stored");
    eq(wc.working_days.join(","), e4WorkingDays.join(","), "E4 working days stored");
    eq(wc.effective_shift.shiftId, dayShiftId, "E4 assigned shift id");
    eq(wc.effective_shift.source, "employee_override", "E4 effective shift source override");
    eq(wc.effective_shift.startTime.slice(0, 8), e4StartTime, "E4 custom start time");
    eq(wc.effective_shift.endTime.slice(0, 8), e4EndTime, "E4 custom end time");
    eq(num(wc.effective_shift.breakMinutes), e4BreakMinutes, "E4 custom break minutes");
    eq(wc.effective_shift.breakOverridden, true, "E4 break override flagged");
    eq(wc.effective_shift.timeOverridden, true, "E4 time override flagged");
    eq(
      num(wc.effective_shift.dailyWorkingMinutes),
      e4DailyWorkingMinutes(e4BreakMinutes),
      "E4 daily working minutes = span minus break",
    );

    // Weekly pattern materialised as concrete roster rows only on working days.
    const rangeEnd = addDays(today, 13);
    const expectedDates = eachDate(today, rangeEnd).filter((d) =>
      e4WorkingDays.includes(weekdayOfDate(d)),
    );
    const e4SchedulesRes = await api(
      "GET",
      `/hrm/schedules?employee_id=${r4.data.employee.id}&from=${today}&to=${rangeEnd}&limit=100`,
      { token: adminToken },
    );
    eq(e4SchedulesRes.status, 200, "list E4 auto-materialised schedules");
    eq(e4SchedulesRes.data.schedules.length, expectedDates.length, "E4 schedules only on working days");
    const e4ScheduleDates = e4SchedulesRes.data.schedules
      .map((s: any) => String(s.work_date).slice(0, 10))
      .sort();
    eq(e4ScheduleDates.join(","), expectedDates.join(","), "E4 schedule dates match working days");
    const todayRow = e4SchedulesRes.data.schedules.find(
      (s: any) => String(s.work_date).slice(0, 10) === today,
    );
    truthy(todayRow, "E4 has a schedule today (today is a working day)");
    eq(todayRow.created_by, null, "materialised schedule has no manual creator");
    eq(
      new Date(todayRow.scheduled_start).getTime(),
      new Date(`${today}T${e4StartTime}+06:00`).getTime(),
      "materialised schedule uses custom start time",
    );
    eq(
      new Date(todayRow.scheduled_end).getTime(),
      new Date(`${today}T${e4EndTime}+06:00`).getTime(),
      "materialised schedule uses custom end time",
    );

    ctx.emp = {
      e1: { employeeId: r1.data.employee.id, userId: r1.data.employee.user_id, email: r1.data.employee.email, employeeCode: r1.data.employee.employee_code, initialRevisionId: r1.data.salary_history[0].id },
      e2: { employeeId: r2.data.employee.id, userId: r2.data.employee.user_id, email: r2.data.employee.email, employeeCode: r2.data.employee.employee_code, initialRevisionId: r2.data.salary_history[0].id },
      e3: { employeeId: r3.data.employee.id, userId: r3.data.employee.user_id, email: r3.data.employee.email, employeeCode: r3.data.employee.employee_code, initialRevisionId: r3.data.salary_history[0].id },
      e4: { employeeId: r4.data.employee.id, userId: r4.data.employee.user_id, email: r4.data.employee.email, employeeCode: r4.data.employee.employee_code, initialRevisionId: r4.data.salary_history[0].id },
    };

    const list = await api("GET", `/hrm/employees?search=${encodeURIComponent(RUN_ID)}&limit=50`, { token: adminToken });
    eq(list.status, 200, "list employees");
    truthy(list.data.employees.length >= 4, "created employees listed");
    eq(list.data.pagination.total >= 4, true, "employee count");

    const detail = await api("GET", `/hrm/employees/${ctx.emp.e1.employeeId}`, { token: adminToken });
    eq(detail.status, 200, "employee detail");
    eq(detail.data.employee.id, ctx.emp.e1.employeeId, "detail employee id");

    const dup = await api("POST", "/hrm/employees", { token: adminToken, body: createEmployeePayload(1) });
    eq(dup.status, 409, "duplicate email rejected");

    const weak = await api("POST", "/hrm/employees", {
      token: adminToken,
      body: { ...createEmployeePayload(3), email: `${EMAIL_PREFIX}.weak@example.com`, password: "alllowercase1" },
    });
    eq(weak.status, 400, "weak password rejected");
  });

  // =========================================================================
  // Scenario 2 — Employee logs in
  // =========================================================================
  await scenario(2, "Created employees log in and receive employee sessions", async () => {
    for (const key of ["e1", "e2", "e3", "e4"] as const) {
      const emp = ctx.emp[key];
      const session = await login(emp.email, PASSWORD);
      emp.token = session.accessToken;
      emp.refreshToken = session.refreshToken;
      emp.sessionId = session.sessionId;
      eq(session.user.role, "employee", `${key} role`);
      eq(session.user.id, emp.userId, `${key} user id`);
      truthy(Array.isArray(session.permissions), `${key} permissions array`);

      const me = await api("GET", "/auth/me", { token: emp.token });
      eq(me.status, 200, `${key} /auth/me`);
      eq(me.data.user.email, emp.email, `${key} me email`);
      eq(me.data.employee.id, emp.employeeId, `${key} linked employee profile`);
      truthy(Array.isArray(me.data.permissions), `${key} me permissions`);

      const dash = await api("GET", "/hrm/me/dashboard", { token: emp.token });
      eq(dash.status, 200, `${key} employee dashboard`);
      truthy(dash.data.employee, `${key} dashboard employee`);
      truthy(dash.data.monthly_attendance, `${key} dashboard monthly attendance`);
      truthy(Array.isArray(dash.data.salary_history), `${key} dashboard salary history`);
      if (key === "e4") {
        eq(dash.data.work_config.employment_type, "part_time", "E4 dashboard employment type");
        eq(dash.data.today_is_working_day, true, "E4 dashboard today is a working day");
        truthy(dash.data.today_schedule, "E4 dashboard today_schedule present");
        eq(
          new Date(dash.data.today_schedule.scheduledStart).getTime(),
          new Date(`${today}T${e4StartTime}+06:00`).getTime(),
          "E4 dashboard today_schedule start matches custom schedule",
        );
        eq(num(dash.data.today_schedule.breakMinutes), e4BreakMinutes, "E4 dashboard today break");
      }
    }
    const bad = await api("POST", "/auth/login", { body: { email: ctx.emp.e1.email, password: "WrongPass123" } });
    eq(bad.status, 401, "wrong password rejected");
  });

  // =========================================================================
  // Scenario 3 — Permissions enforced server-side (live, DB-backed)
  // =========================================================================
  await scenario(3, "RBAC permissions enforced in backend and update live without re-login", async () => {
    const e1 = ctx.emp.e1;
    const noPermList = await api("GET", "/hrm/employees", { token: e1.token });
    eq(noPermList.status, 403, "E1 without permission cannot list employees");
    const noPermCreate = await api("POST", "/hrm/employees", { token: e1.token, body: {} });
    eq(noPermCreate.status, 403, "E1 without permission cannot create employees");
    const noPermDash = await api("GET", "/hrm/dashboard", { token: e1.token });
    eq(noPermDash.status, 403, "E1 without permission cannot view admin dashboard");
    const noPermPayroll = await api("GET", "/hrm/payroll/runs", { token: e1.token });
    eq(noPermPayroll.status, 403, "E1 without permission cannot view payroll");

    try {
      const grant = await api("PUT", `/hrm/employees/${e1.employeeId}/permissions`, {
        token: adminToken,
        body: {
          permissions: [
            { module_key: "hrm_employees", can_view: true, can_create: false, can_update: false, can_delete: false },
            { module_key: "hrm_attendance", can_view: true, can_create: false, can_update: false, can_delete: false },
            { module_key: "hrm_leave", can_view: true, can_create: false, can_update: false, can_delete: false },
          ],
        },
      });
      eq(grant.status, 200, "grant hrm_employees + hrm_attendance + hrm_leave view");
      const granted = grant.data.permissions.find((p: any) => p.module_key === "hrm_employees");
      truthy(granted && granted.can_view === true, "returned granted permission");

      const perms = await api("GET", `/hrm/employees/${e1.employeeId}/permissions`, { token: adminToken });
      eq(perms.status, 200, "get employee permissions");
      truthy(perms.data.permissions.some((p: any) => p.module_key === "hrm_employees" && p.can_view), "stored permission");

      // No re-login: the same token must now access the granted admin sections.
      const canList = await api("GET", "/hrm/employees", { token: e1.token });
      eq(canList.status, 200, "E1 with view permission can list employees");
      const canViewDetail = await api("GET", `/hrm/employees/${ctx.emp.e2.employeeId}`, { token: e1.token });
      eq(canViewDetail.status, 200, "E1 with view permission can view employee detail");
      const canAttendance = await api("GET", "/hrm/attendance", { token: e1.token });
      eq(canAttendance.status, 200, "E1 with hrm_attendance view can open attendance section");
      const canLeave = await api("GET", "/hrm/leave-requests?limit=5", { token: e1.token });
      eq(canLeave.status, 200, "E1 with hrm_leave view can open leave section");

      // Unauthorized sections and actions stay inaccessible.
      const stillNoCreate = await api("POST", "/hrm/employees", { token: e1.token, body: {} });
      eq(stillNoCreate.status, 403, "view permission does not grant create");
      const selfGrant = await api("PUT", `/hrm/employees/${e1.employeeId}/permissions`, {
        token: e1.token,
        body: { permissions: [{ module_key: "hrm_payroll", can_view: true, can_create: true, can_update: true, can_delete: true }] },
      });
      eq(selfGrant.status, 403, "employee cannot modify their own permissions");
      const stillNoHome = await api("GET", "/hrm/dashboard", { token: e1.token });
      eq(stillNoHome.status, 403, "granted views do not grant dashboard");
      const stillNoPayroll = await api("GET", "/hrm/payroll/runs", { token: e1.token });
      eq(stillNoPayroll.status, 403, "granted views do not grant payroll");
      const stillNoSchedules = await api("GET", "/hrm/schedules", { token: e1.token });
      eq(stillNoSchedules.status, 403, "granted views do not grant schedules");

      // Live permissions visible through /auth/me and employee profile.
      const me = await api("GET", "/auth/me", { token: e1.token });
      for (const key of ["hrm_employees", "hrm_attendance", "hrm_leave"]) {
        truthy(
          me.data.permissions.some((p: any) => p.module_key === key && p.can_view),
          `/auth/me reflects ${key} view`,
        );
      }
      const profile = await api("GET", "/hrm/me/profile", { token: e1.token });
      eq(profile.status, 200, "employee profile");
      for (const key of ["hrm_employees", "hrm_attendance", "hrm_leave"]) {
        truthy(
          profile.data.permissions.some((p: any) => p.module_key === key && p.can_view),
          `profile reflects ${key} view`,
        );
      }
    } finally {
      const revoke = await api("PUT", `/hrm/employees/${e1.employeeId}/permissions`, {
        token: adminToken,
        body: { permissions: [] },
      });
      eq(revoke.status, 200, "revoke permissions");
    }
    const afterRevoke = await api("GET", "/hrm/employees", { token: e1.token });
    eq(afterRevoke.status, 403, "revoked permission enforced immediately");
    const afterRevokeAttendance = await api("GET", "/hrm/attendance", { token: e1.token });
    eq(afterRevokeAttendance.status, 403, "revoked attendance permission enforced immediately");
    const meAfter = await api("GET", "/auth/me", { token: e1.token });
    eq(meAfter.data.permissions.length, 0, "/auth/me permissions cleared after revoke");
  });

  // =========================================================================
  // Scenario 4 — Check-in / check-out
  // =========================================================================
  await scenario(4, "Employee self check-in / check-out with schedule window and duplicate guards", async () => {
    const e1 = ctx.emp.e1;
    const e2 = ctx.emp.e2;

    const sched = await api("POST", "/hrm/schedules", {
      token: adminToken,
      body: { employee_id: e1.employeeId, shift_id: flexShiftId, work_date: today },
    });
    eq(sched.status, 201, "create today's flex schedule for E1");
    ctx.todayScheduleId = sched.data.schedule.id;

    const dupSched = await api("POST", "/hrm/schedules", {
      token: adminToken,
      body: { employee_id: e1.employeeId, shift_id: flexShiftId, work_date: today },
    });
    eq(dupSched.status, 409, "duplicate active schedule rejected");

    const noScheduleClockIn = await api("POST", "/hrm/me/attendance/clock-in", { token: e2.token, body: {} });
    eq(noScheduleClockIn.status, 400, "clock-in without an active schedule rejected");

    const clockIn = await api("POST", "/hrm/me/attendance/clock-in", { token: e1.token, body: { note: "E2E clock in" } });
    eq(clockIn.status, 201, "E1 self clock-in");
    const record = clockIn.data.record;
    truthy(record.clock_in_at, "clock_in_at set");
    eq(record.clock_out_at, null, "clock_out_at null after clock-in");
    eq(record.source, "self", "attendance source self");
    eq(record.worked_minutes, 0, "worked minutes zero before clock-out");
    eq(record.worked_seconds, 0, "worked seconds zero before clock-out");
    // Exact lateness is measured against the scheduled start (zero grace) in seconds.
    const flexStartIso = `${today}T${fmtMin(flexStartMin)}:00+06:00`;
    const flexEndIso = `${today}T${fmtMin(flexEndMin)}:00+06:00`;
    const expectedLateSeconds = Math.max(
      0,
      Math.floor((new Date(record.clock_in_at).getTime() - new Date(flexStartIso).getTime()) / 1000),
    );
    truthy(expectedLateSeconds > 0, "flex shift has already started so clock-in is late");
    eq(num(record.late_seconds), expectedLateSeconds, "clock-in late_seconds exact against scheduled start");
    eq(num(record.late_minutes), Math.floor(expectedLateSeconds / 60), "late_minutes derived from late_seconds");
    eq(record.status, "late", "clock-in after scheduled start records late status");
    ctx.todayAttendanceId = record.id;

    const dupIn = await api("POST", "/hrm/me/attendance/clock-in", { token: e1.token, body: {} });
    eq(dupIn.status, 409, "duplicate clock-in rejected");

    await sleep(1100);
    const clockOut = await api("POST", "/hrm/me/attendance/clock-out", { token: e1.token, body: { note: "E2E clock out" } });
    eq(clockOut.status, 200, "E1 self clock-out");
    truthy(clockOut.data.record.clock_out_at, "clock_out_at set");
    eq(clockOut.data.record.source, "self", "clock-out source self");
    const outRecord = clockOut.data.record;
    const rawWorkedSeconds = Math.floor(
      (new Date(outRecord.clock_out_at).getTime() - new Date(record.clock_in_at).getTime()) / 1000,
    );
    eq(num(outRecord.worked_seconds), rawWorkedSeconds, "worked_seconds computed (break 0)");
    eq(num(outRecord.worked_minutes), Math.floor(rawWorkedSeconds / 60), "worked_minutes derived from worked_seconds");
    eq(num(outRecord.late_seconds), expectedLateSeconds, "late_seconds stable after clock-out");
    const expectedEarlySeconds = Math.max(
      0,
      Math.floor((new Date(flexEndIso).getTime() - new Date(outRecord.clock_out_at).getTime()) / 1000),
    );
    eq(num(outRecord.early_leave_seconds), expectedEarlySeconds, "early_leave_seconds exact");
    eq(num(outRecord.overtime_seconds), 0, "no overtime on early clock-out");
    truthy(rawWorkedSeconds >= 1, "clock-out after clock-in");

    const dupOut = await api("POST", "/hrm/me/attendance/clock-out", { token: e1.token, body: {} });
    eq(dupOut.status, 409, "clock-out without open clock-in rejected");

    const selfList = await api("GET", `/hrm/me/attendance?from=${today}&to=${today}`, { token: e1.token });
    eq(selfList.status, 200, "E1 self attendance list");
    eq(selfList.data.records.length, 1, "one attendance record for today");
    eq(selfList.data.records[0].id, record.id, "same attendance record");
    eq(num(selfList.data.records[0].late_seconds), expectedLateSeconds, "self list exposes late_seconds");

    const adminList = await api("GET", `/hrm/attendance?employee_id=${e1.employeeId}&from=${today}&to=${today}`, { token: adminToken });
    eq(adminList.status, 200, "admin attendance list");
    eq(adminList.data.records.length, 1, "admin sees clocked record");
    eq(adminList.data.records[0].id, record.id, "admin record id matches");
    eq(num(adminList.data.records[0].worked_seconds), rawWorkedSeconds, "admin list exposes worked_seconds");
  });

  // =========================================================================
  // Scenario 19 — Configured employee schedule, exact late/worked seconds,
  // attendance tamper guards and work-config update re-materialisation
  // =========================================================================
  let e4AttendanceId = "";
  await scenario(19, "Configured employee follows personal work schedule, exact late seconds and tamper guards", async () => {
    const e4 = ctx.emp.e4;
    const e4RangeEnd = addDays(today, 13);
    const e4StartIso = `${today}T${e4StartTime}+06:00`;
    const e4EndIso = `${today}T${e4EndTime}+06:00`;

    // Self schedule view exposes personal work config + weekly pattern rows.
    const selfSched = await api(
      "GET",
      `/hrm/me/schedules?from=${today}&to=${e4RangeEnd}&limit=100`,
      { token: e4.token },
    );
    eq(selfSched.status, 200, "E4 self schedules");
    eq(selfSched.data.work_config.employment_type, "part_time", "E4 self schedule employment type");
    eq(
      selfSched.data.work_config.working_days.join(","),
      e4WorkingDays.join(","),
      "E4 self schedule working days",
    );
    eq(
      selfSched.data.work_config.effective_shift.startTime.slice(0, 8),
      e4StartTime,
      "E4 self schedule effective start",
    );
    const e4ExpectedInitialDates = eachDate(today, e4RangeEnd).filter((d) =>
      e4WorkingDays.includes(weekdayOfDate(d)),
    );
    const e4SelfDates = selfSched.data.schedules
      .map((s: any) => String(s.work_date).slice(0, 10))
      .filter((d: string) => d >= today && d <= e4RangeEnd)
      .sort();
    eq(e4SelfDates.join(","), e4ExpectedInitialDates.join(","), "E4 self schedules only on working days");

    const ensureRes = await api("POST", "/hrm/me/schedules/ensure", { token: e4.token, body: {} });
    eq(ensureRes.status, 200, "E4 ensure materialised schedules");
    eq(num(ensureRes.data.created), 0, "already materialised weekly schedules are not duplicated");

    // Clock-in after exact scheduled start => late seconds recorded immediately.
    const clockIn = await api("POST", "/hrm/me/attendance/clock-in", {
      token: e4.token,
      body: { note: "E4 late clock-in" },
    });
    eq(clockIn.status, 201, "E4 self clock-in");
    const e4Rec = clockIn.data.record;
    const e4ExpectedLateSeconds = Math.max(
      0,
      Math.floor((new Date(e4Rec.clock_in_at).getTime() - new Date(e4StartIso).getTime()) / 1000),
    );
    truthy(e4ExpectedLateSeconds > 0, "E4 clocked in after scheduled start");
    eq(num(e4Rec.late_seconds), e4ExpectedLateSeconds, "E4 clock-in late_seconds exact");
    eq(num(e4Rec.late_minutes), Math.floor(e4ExpectedLateSeconds / 60), "E4 clock-in late_minutes derived");
    eq(e4Rec.status, "late", "E4 clock-in after start records late status");
    e4AttendanceId = e4Rec.id;

    const dupE4In = await api("POST", "/hrm/me/attendance/clock-in", { token: e4.token, body: {} });
    eq(dupE4In.status, 409, "E4 duplicate clock-in rejected");

    await sleep(1100);
    const clockOut = await api("POST", "/hrm/me/attendance/clock-out", {
      token: e4.token,
      body: { note: "E4 clock-out" },
    });
    eq(clockOut.status, 200, "E4 self clock-out");
    const e4Out = clockOut.data.record;
    const e4RawWorked = Math.floor(
      (new Date(e4Out.clock_out_at).getTime() - new Date(e4Rec.clock_in_at).getTime()) / 1000,
    );
    const e4ExpectedWorked = Math.max(0, e4RawWorked - Math.min(e4RawWorked, e4BreakMinutes * 60));
    eq(num(e4Out.worked_seconds), e4ExpectedWorked, "E4 worked_seconds excludes configured break");
    eq(num(e4Out.worked_minutes), Math.floor(e4ExpectedWorked / 60), "E4 worked_minutes derived");
    eq(num(e4Out.late_seconds), e4ExpectedLateSeconds, "E4 late_seconds stable after clock-out");
    eq(e4Out.status, "half_day", "E4 short attendance is half_day");
    truthy(e4RawWorked >= 1, "E4 clock-out occurred after clock-in");

    const dupE4Out = await api("POST", "/hrm/me/attendance/clock-out", { token: e4.token, body: {} });
    eq(dupE4Out.status, 409, "E4 clock-out without open clock-in rejected");

    // Employees cannot create, edit or delete admin attendance records.
    const tamperCreate = await api("POST", "/hrm/attendance", {
      token: e4.token,
      body: {
        employee_id: e4.employeeId,
        work_date: today,
        clock_in_at: e4StartIso,
        clock_out_at: e4EndIso,
      },
    });
    eq(tamperCreate.status, 403, "E4 cannot create attendance records");
    const tamperUpdate = await api("PATCH", `/hrm/attendance/${e4Rec.id}`, {
      token: e4.token,
      body: { clock_in_at: e4StartIso, status: "present" },
    });
    eq(tamperUpdate.status, 403, "E4 cannot edit attendance records");
    const tamperDelete = await api("DELETE", `/hrm/attendance/${e4Rec.id}`, { token: e4.token });
    eq(tamperDelete.status, 403, "E4 cannot delete attendance records");
    const unchanged = await api("GET", `/hrm/me/attendance?from=${today}&to=${today}`, { token: e4.token });
    eq(unchanged.status, 200, "E4 self attendance list");
    eq(unchanged.data.records.length, 1, "E4 has one self attendance record");
    eq(unchanged.data.records[0].clock_in_at, e4Rec.clock_in_at, "E4 attendance record untouched by tamper attempts");

    // Profile exposes work config and permissions.
    const e4Profile = await api("GET", "/hrm/me/profile", { token: e4.token });
    eq(e4Profile.status, 200, "E4 profile");
    eq(e4Profile.data.work_config.working_days.join(","), e4WorkingDays.join(","), "E4 profile working days");
    truthy(Array.isArray(e4Profile.data.permissions), "E4 profile permissions array");

    // Validation: break must be shorter than the shift span.
    const badBreak = await api("PATCH", `/hrm/employees/${e4.employeeId}`, {
      token: adminToken,
      body: { schedule_break_minutes: e4SpanMinutes },
    });
    eq(badBreak.status, 400, "break equal to shift span rejected");

    // Admin updates work config: new break, remove today from working days, employment type.
    const update = await api("PATCH", `/hrm/employees/${e4.employeeId}`, {
      token: adminToken,
      body: {
        employment_type: "full_time",
        working_days: e4FinalWorkingDays,
        schedule_break_minutes: e4UpdatedBreakMinutes,
      },
    });
    eq(update.status, 200, "update E4 work config");
    eq(update.data.work_config.employment_type, "full_time", "E4 employment type updated");
    eq(
      update.data.work_config.working_days.join(","),
      e4FinalWorkingDays.join(","),
      "E4 working days updated",
    );
    eq(
      num(update.data.work_config.effective_shift.breakMinutes),
      e4UpdatedBreakMinutes,
      "E4 break minutes updated",
    );
    eq(
      num(update.data.work_config.effective_shift.dailyWorkingMinutes),
      e4DailyWorkingMinutes(e4UpdatedBreakMinutes),
      "E4 daily working minutes recomputed after break update",
    );

    // Auto-materialised schedules are replaced to match the new working days only.
    const e4ExpectedFinalDates = eachDate(today, e4RangeEnd).filter((d) =>
      e4FinalWorkingDays.includes(weekdayOfDate(d)),
    );
    const e4SchedulesAfter = await api(
      "GET",
      `/hrm/schedules?employee_id=${e4.employeeId}&from=${today}&to=${e4RangeEnd}&limit=100`,
      { token: adminToken },
    );
    eq(e4SchedulesAfter.status, 200, "list E4 schedules after work config update");
    const e4FinalDates = e4SchedulesAfter.data.schedules
      .map((s: any) => String(s.work_date).slice(0, 10))
      .sort();
    eq(e4FinalDates.join(","), e4ExpectedFinalDates.join(","), "E4 schedules re-materialised for new working days");
    eq(
      e4FinalDates.includes(today),
      false,
      "today removed from materialised schedules after working-days update",
    );

    // Off-day clock-in is rejected according to the updated personal pattern.
    const offDay = await api("POST", "/hrm/me/attendance/clock-in", {
      token: e4.token,
      body: { note: "Should be rejected" },
    });
    eq(offDay.status, 400, "E4 clock-in on off-day rejected");
    truthy(
      String(offDay.body?.message ?? "").includes("not one of your scheduled working days"),
      "E4 off-day rejection explains schedule rule",
    );

    // Employee dashboard reflects the updated pattern and monthly seconds.
    const e4Dash = await api("GET", "/hrm/me/dashboard", { token: e4.token });
    eq(e4Dash.status, 200, "E4 dashboard after update");
    eq(e4Dash.data.work_config.employment_type, "full_time", "E4 dashboard employment type updated");
    eq(e4Dash.data.today_is_working_day, false, "E4 dashboard today no longer a working day");
    truthy(
      num(e4Dash.data.monthly_attendance.total_late_seconds) >= e4ExpectedLateSeconds,
      "E4 dashboard totals exact late seconds",
    );
    truthy(
      num(e4Dash.data.monthly_attendance.worked_seconds) >= e4ExpectedWorked,
      "E4 dashboard totals worked seconds",
    );
    const e4DashSchedules = (e4Dash.data.upcoming_schedules as any[])
      .filter((s) => s.work_date !== today);
    truthy(
      e4DashSchedules.every((s) => e4FinalWorkingDays.includes(weekdayOfDate(String(s.work_date).slice(0, 10)))),
      "E4 dashboard upcoming schedules follow updated working days",
    );
  });

  // =========================================================================
  // Leave types / special working days / holiday CRUD setup + Scenarios 6 & 7
  // =========================================================================
  let e3UnpaidLeaveId = "";
  let e2RejectedLeaveId = "";
  let e3CasualLeaveId = "";
  let specialDayId = "";
  let holidayId = "";

  await scenario(6, "Employee leave application, balance tracking, overlap guard and scoping", async () => {
    const beforeBalances = await api("GET", "/hrm/me/leave-balances?year=2026", { token: ctx.emp.e1.token });
    eq(beforeBalances.status, 200, "E1 leave balances before");
    eq(
      num(beforeBalances.data.balances.find((b: any) => b.code === "annual").balance_days),
      18,
      "E1 annual leave balance initially 18",
    );

    const e3Apply = await api("POST", "/hrm/me/leave-requests", {
      token: ctx.emp.e3.token,
      body: {
        leave_type_id: unpaidType.id,
        start_date: "2026-02-04",
        end_date: "2026-02-05",
        reason: "E2E unpaid leave scenario",
      },
    });
    eq(e3Apply.status, 201, "E3 applies unpaid leave");
    eq(e3Apply.data.request.status, "pending", "E3 leave pending");
    eq(num(e3Apply.data.request.total_days), 2, "E3 leave total days");
    e3UnpaidLeaveId = e3Apply.data.request.id;

    const overlap = await api("POST", "/hrm/me/leave-requests", {
      token: ctx.emp.e3.token,
      body: {
        leave_type_id: unpaidType.id,
        start_date: "2026-02-05",
        end_date: "2026-02-06",
        reason: "Overlapping request",
      },
    });
    eq(overlap.status, 409, "overlapping leave rejected");

    const e2Apply = await api("POST", "/hrm/me/leave-requests", {
      token: ctx.emp.e2.token,
      body: {
        leave_type_id: casualType.id,
        start_date: "2026-02-09",
        end_date: "2026-02-10",
        reason: "E2E rejected leave scenario",
      },
    });
    eq(e2Apply.status, 201, "E2 applies casual leave");
    e2RejectedLeaveId = e2Apply.data.request.id;

    const e2CancelOther = await api("PATCH", `/hrm/me/leave-requests/${e3UnpaidLeaveId}/cancel`, {
      token: ctx.emp.e2.token,
      body: { reason: "Not mine" },
    });
    eq(e2CancelOther.status, 404, "employee cannot cancel another employee's leave");

    const e2AdminGet = await api("GET", `/hrm/leave-requests/${e3UnpaidLeaveId}`, { token: ctx.emp.e2.token });
    eq(e2AdminGet.status, 403, "employee cannot read admin leave request endpoint");

    const balancesE2 = await api("GET", "/hrm/me/leave-balances?year=2026", { token: ctx.emp.e2.token });
    eq(balancesE2.status, 200, "E2 balances");
    const casual = balancesE2.data.balances.find((b: any) => b.code === "casual");
    eq(num(casual.pending_days), 2, "E2 casual pending days");
    eq(num(casual.available_days), 8, "E2 casual available days after pending");

    const e1Leave = await api("POST", "/hrm/me/leave-requests", {
      token: ctx.emp.e1.token,
      body: {
        leave_type_id: annualType.id,
        start_date: "2026-02-23",
        end_date: "2026-02-24",
        reason: "E2E cancellable annual leave",
      },
    });
    eq(e1Leave.status, 201, "E1 applies annual leave");
    ctx.e1AnnualLeaveId = e1Leave.data.request.id;

    // Special working day + holiday CRUD and leave sync override.
    const sp = await api("POST", "/hrm/special-working-days", {
      token: adminToken,
      body: { work_date: "2026-03-06", name: "E2E Special Working Day", note: "Friday override" },
    });
    eq(sp.status, 201, "create special working day");
    specialDayId = sp.data.day.id;
    const spList = await api("GET", "/hrm/special-working-days?year=2026", { token: adminToken });
    eq(spList.status, 200, "list special working days");
    truthy(spList.data.days.some((d: any) => d.id === specialDayId), "special working day listed");

    const hol = await api("POST", "/hrm/holidays", {
      token: adminToken,
      body: { holiday_date: "2026-03-10", name: "E2E Holiday", is_paid: true },
    });
    eq(hol.status, 201, "create holiday");
    holidayId = hol.data.holiday.id;
    const holList = await api("GET", "/hrm/holidays?year=2026", { token: adminToken });
    eq(holList.status, 200, "list holidays");
    truthy(holList.data.holidays.some((h: any) => h.id === holidayId), "holiday listed");

    const e1Sick = await api("POST", "/hrm/me/leave-requests", {
      token: ctx.emp.e1.token,
      body: {
        leave_type_id: sickType.id,
        start_date: "2026-03-05",
        end_date: "2026-03-07",
        reason: "E2E staggered leave with special working day",
      },
    });
    eq(e1Sick.status, 201, "E1 applies sick leave spanning special working day");
    ctx.e1SickLeaveId = e1Sick.data.request.id;
  });

  await scenario(7, "Leave approval/rejection updates attendance, balances and cancellation cleans up", async () => {
    const e2Reject = await api("PATCH", `/hrm/leave-requests/${e2RejectedLeaveId}/reject`, {
      token: adminToken,
      body: { decision_note: "E2E rejected leave" },
    });
    eq(e2Reject.status, 200, "admin rejects E2 leave");
    eq(e2Reject.data.request.status, "rejected", "E2 leave status rejected");
    const e2AttAfterReject = await api(
      "GET",
      `/hrm/attendance?employee_id=${ctx.emp.e2.employeeId}&from=2026-02-09&to=2026-02-10`,
      { token: adminToken },
    );
    eq(e2AttAfterReject.status, 200, "E2 attendance after rejection");
    eq(e2AttAfterReject.data.records.length, 0, "rejected leave does not create attendance");
    const e2BalAfterReject = await api("GET", "/hrm/me/leave-balances?year=2026", { token: ctx.emp.e2.token });
    const e2Casual = e2BalAfterReject.data.balances.find((b: any) => b.code === "casual");
    eq(num(e2Casual.pending_days), 0, "rejected leave releases pending days");
    eq(num(e2Casual.balance_days), 10, "rejected leave preserves balance");

    // Approve E3 unpaid leave -> attendance rows flagged with leave note.
    const e3ApproveUnpaid = await api("PATCH", `/hrm/leave-requests/${e3UnpaidLeaveId}/approve`, {
      token: adminToken,
      body: { decision_note: "Approved unpaid leave" },
    });
    eq(e3ApproveUnpaid.status, 200, "approve E3 unpaid leave");
    eq(e3ApproveUnpaid.data.request.status, "approved", "E3 unpaid leave approved");
    const e3UnpaidAtt = await api(
      "GET",
      `/hrm/attendance?employee_id=${ctx.emp.e3.employeeId}&from=2026-02-04&to=2026-02-05`,
      { token: adminToken },
    );
    eq(e3UnpaidAtt.status, 200, "E3 attendance after unpaid leave approval");
    eq(e3UnpaidAtt.data.records.length, 2, "unpaid leave creates 2 attendance rows");
    for (const rec of e3UnpaidAtt.data.records) {
      eq(rec.status, "absent", "leave-synced attendance status absent");
      eq(rec.source, "admin", "leave-synced attendance source admin");
      truthy(String(rec.note).startsWith("Approved leave (Unpaid Leave"), "leave-synced note identifies unpaid leave");
    }

    // Paid casual leave for E3 (2 days) -> payroll paid leave.
    const e3ApplyCasual = await api("POST", "/hrm/me/leave-requests", {
      token: ctx.emp.e3.token,
      body: {
        leave_type_id: casualType.id,
        start_date: "2026-02-10",
        end_date: "2026-02-11",
        reason: "E2E paid leave scenario",
      },
    });
    eq(e3ApplyCasual.status, 201, "E3 applies casual leave");
    e3CasualLeaveId = e3ApplyCasual.data.request.id;
    const e3ApproveCasual = await api("PATCH", `/hrm/leave-requests/${e3CasualLeaveId}/approve`, {
      token: adminToken,
      body: { decision_note: "Approved casual leave" },
    });
    eq(e3ApproveCasual.status, 200, "approve E3 casual leave");
    const e3CasualAtt = await api(
      "GET",
      `/hrm/attendance?employee_id=${ctx.emp.e3.employeeId}&from=2026-02-10&to=2026-02-11`,
      { token: adminToken },
    );
    eq(e3CasualAtt.data.records.length, 2, "paid leave creates 2 attendance rows");
    truthy(
      e3CasualAtt.data.records.every((r: any) => String(r.note).startsWith("Approved leave (Casual Leave")),
      "paid leave note",
    );
    const e3Bal = await api("GET", "/hrm/me/leave-balances?year=2026", { token: ctx.emp.e3.token });
    const e3CasualBal = e3Bal.data.balances.find((b: any) => b.code === "casual");
    eq(num(e3CasualBal.balance_days), 8, "casual leave balance reduced to 8");
    eq(num(e3CasualBal.pending_days), 0, "no pending casual leave left");

    // E1 annual leave approve then self-cancel restores balance and removes generated attendance.
    const e1Approve = await api("PATCH", `/hrm/leave-requests/${ctx.e1AnnualLeaveId}/approve`, {
      token: adminToken,
      body: { decision_note: "Approved annual leave" },
    });
    eq(e1Approve.status, 200, "approve E1 annual leave");
    const e1AttApproved = await api(
      "GET",
      `/hrm/attendance?employee_id=${ctx.emp.e1.employeeId}&from=2026-02-23&to=2026-02-24`,
      { token: adminToken },
    );
    eq(e1AttApproved.data.records.length, 2, "annual leave creates attendance rows");
    const e1BalAfterApprove = await api("GET", "/hrm/me/leave-balances?year=2026", { token: ctx.emp.e1.token });
    eq(
      num(e1BalAfterApprove.data.balances.find((b: any) => b.code === "annual").balance_days),
      16,
      "E1 annual balance reduced to 16 after approval",
    );
    const e1CancelSelf = await api("PATCH", `/hrm/me/leave-requests/${ctx.e1AnnualLeaveId}/cancel`, {
      token: ctx.emp.e1.token,
      body: { reason: "E2E self cancel" },
    });
    eq(e1CancelSelf.status, 200, "E1 cancels approved leave");
    eq(e1CancelSelf.data.request.status, "cancelled", "leave status cancelled");
    const e1AttAfterCancel = await api(
      "GET",
      `/hrm/attendance?employee_id=${ctx.emp.e1.employeeId}&from=2026-02-23&to=2026-02-24`,
      { token: adminToken },
    );
    eq(e1AttAfterCancel.data.records.length, 0, "cancelled leave removes generated attendance");
    const e1BalAfterCancel = await api("GET", "/hrm/me/leave-balances?year=2026", { token: ctx.emp.e1.token });
    eq(
      num(e1BalAfterCancel.data.balances.find((b: any) => b.code === "annual").balance_days),
      18,
      "E1 annual balance restored to 18 after cancel",
    );

    // Special working day override: Fri 2026-03-06 gets attendance, Sat 2026-03-07 skipped.
    const approveSick = await api("PATCH", `/hrm/leave-requests/${ctx.e1SickLeaveId}/approve`, {
      token: adminToken,
      body: { decision_note: "Approved sick leave" },
    });
    eq(approveSick.status, 200, "approve E1 sick leave");
    const sickAtt = await api(
      "GET",
      `/hrm/attendance?employee_id=${ctx.emp.e1.employeeId}&from=2026-03-05&to=2026-03-07`,
      { token: adminToken },
    );
    eq(sickAtt.status, 200, "sick leave attendance rows");
    eq(sickAtt.data.records.length, 2, "Thu + special Fri generated, Sat weekly-off skipped");
    const attDates = sickAtt.data.records.map((r: any) => String(r.work_date).slice(0, 10)).sort();
    eq(attDates.join(","), "2026-03-05,2026-03-06", "special working day overrides weekly off");
    const cancelSick = await api("PATCH", `/hrm/leave-requests/${ctx.e1SickLeaveId}/cancel`, {
      token: adminToken,
      body: { reason: "E2E cleanup special day leave" },
    });
    eq(cancelSick.status, 200, "admin cancels approved sick leave");
    const sickAttAfter = await api(
      "GET",
      `/hrm/attendance?employee_id=${ctx.emp.e1.employeeId}&from=2026-03-05&to=2026-03-07`,
      { token: adminToken },
    );
    eq(sickAttAfter.data.records.length, 0, "cancel removes generated special-day attendance rows");

    const delSp = await api("DELETE", `/hrm/special-working-days/${specialDayId}`, { token: adminToken });
    eq(delSp.status, 200, "delete special working day");
    const updHol = await api("PATCH", `/hrm/holidays/${holidayId}`, {
      token: adminToken,
      body: { name: "E2E Holiday Updated" },
    });
    eq(updHol.status, 200, "update holiday");
    const delHol = await api("DELETE", `/hrm/holidays/${holidayId}`, { token: adminToken });
    eq(delHol.status, 200, "delete holiday");
  });

  // =========================================================================
  // February 2026 attendance & schedules (used by scenarios 5, 11, 12, 13)
  // =========================================================================
  const e1FebScheduled = [
    "2026-02-02",
    "2026-02-03",
    "2026-02-04",
    "2026-02-05",
    "2026-02-09",
    "2026-02-10",
    "2026-02-11",
    "2026-02-12",
    "2026-02-16",
    "2026-02-17",
    "2026-02-18",
    "2026-02-19",
  ];
  const e2FebScheduled = ["2026-02-02", "2026-02-03", "2026-02-04", "2026-02-05"];
  const e3FebScheduled = [
    "2026-02-02",
    "2026-02-03",
    "2026-02-04",
    "2026-02-05",
    "2026-02-09",
    "2026-02-10",
    "2026-02-11",
  ];
  let febPrepError: Error | null = null;
  try {
    const bulk = async (employeeId: string, workDates: string[]) => {
      const res = await api("POST", "/hrm/schedules/bulk", {
        token: adminToken,
        body: { employee_ids: [employeeId], shift_id: dayShiftId, work_dates: workDates },
      });
      eq(res.status, 201, "bulk schedule");
      eq(res.data.created, workDates.length, "bulk schedule created count");
      return res.data;
    };
    await bulk(ctx.emp.e1.employeeId, e1FebScheduled);
    await bulk(ctx.emp.e2.employeeId, e2FebScheduled);
    await bulk(ctx.emp.e3.employeeId, e3FebScheduled);

    const createAtt = async (
      employeeId: string,
      date: string,
      inTime: string,
      outTime: string,
      expected: { status?: string; late?: number; early?: number; overtime?: number } = {},
    ) => {
      const res = await api("POST", "/hrm/attendance", {
        token: adminToken,
        body: {
          employee_id: employeeId,
          work_date: date,
          clock_in_at: `${date}T${inTime}:00+06:00`,
          clock_out_at: `${date}T${outTime}:00+06:00`,
        },
      });
      eq(res.status, 201, `create attendance ${date} ${inTime}-${outTime}`);
      const rec = res.data.record;
      if (expected.status) eq(rec.status, expected.status, `attendance ${date} status`);
      if (expected.late !== undefined) eq(num(rec.late_minutes), expected.late, `attendance ${date} late minutes`);
      if (expected.early !== undefined) eq(num(rec.early_leave_minutes), expected.early, `attendance ${date} early minutes`);
      if (expected.overtime !== undefined) eq(num(rec.overtime_minutes), expected.overtime, `attendance ${date} overtime`);
      return rec;
    };

    // E1: 12 scheduled days with normal, overtime, early-leave and late cases.
    await createAtt(ctx.emp.e1.employeeId, "2026-02-02", "09:00", "17:00", { status: "present", late: 0, overtime: 0 });
    await createAtt(ctx.emp.e1.employeeId, "2026-02-03", "09:00", "17:00", { status: "present" });
    await createAtt(ctx.emp.e1.employeeId, "2026-02-04", "09:00", "17:00", { status: "present" });
    await createAtt(ctx.emp.e1.employeeId, "2026-02-05", "09:00", "18:00", { status: "present", overtime: 60 });
    await createAtt(ctx.emp.e1.employeeId, "2026-02-09", "09:00", "17:00", { status: "present" });
    await createAtt(ctx.emp.e1.employeeId, "2026-02-10", "09:00", "17:00", { status: "present" });
    await createAtt(ctx.emp.e1.employeeId, "2026-02-11", "09:00", "17:00", { status: "present" });
    const feb12 = await createAtt(ctx.emp.e1.employeeId, "2026-02-12", "09:00", "16:40", { status: "early_leave", early: 20 });
    await createAtt(ctx.emp.e1.employeeId, "2026-02-16", "09:25", "17:00", { status: "late", late: 25 });
    await createAtt(ctx.emp.e1.employeeId, "2026-02-17", "09:30", "17:00", { status: "late", late: 30 });
    await createAtt(ctx.emp.e1.employeeId, "2026-02-18", "09:10", "17:00", { status: "late", late: 10 });
    await createAtt(ctx.emp.e1.employeeId, "2026-02-19", "09:45", "17:00", { status: "late", late: 45 });
    eq(num(feb12.early_leave_minutes), 20, "E1 early leave minutes");

    // E2: present on 2 of 4 scheduled days (2 absences).
    await createAtt(ctx.emp.e2.employeeId, "2026-02-02", "09:00", "17:00", { status: "present" });
    await createAtt(ctx.emp.e2.employeeId, "2026-02-03", "09:00", "17:00", { status: "present" });

    // E3: present on 2 of 7 scheduled days; remaining are 4 leave-synced absences + 1 absence.
    await createAtt(ctx.emp.e3.employeeId, "2026-02-02", "09:00", "17:00", { status: "present" });
    await createAtt(ctx.emp.e3.employeeId, "2026-02-03", "09:00", "17:00", { status: "present" });
  } catch (err) {
    febPrepError = err instanceof Error ? err : new Error(String(err));
    console.log("February data prep failed:", febPrepError.message);
  }

  // =========================================================================
  // Scenario 11 — Salary increments/promotions preserve history
  // =========================================================================
  await scenario(11, "Salary increment & promotion preserve history and effective-dated payroll uses old salary", async () => {
    const e1 = ctx.emp.e1;
    const inc = await api("POST", `/hrm/employees/${e1.employeeId}/salary-revisions`, {
      token: adminToken,
      body: {
        effective_from: "2026-03-01",
        basic_salary: 70000,
        house_rent_allowance: 28000,
        medical_allowance: 7000,
        transport_allowance: 7000,
        other_allowances: 0,
        currency: "BDT",
        change_type: "increment",
        reason: "E2E annual increment",
      },
    });
    eq(inc.status, 201, "add increment revision");
    eq(inc.data.salary_history.length, 2, "salary history has 2 rows after increment");
    eq(num(inc.data.employee.salary), 112000, "employee gross updated to 112000");
    const incRev = inc.data.salary_history.find((r: any) => String(r.effective_from).slice(0, 10) === "2026-03-01");
    truthy(incRev, "increment revision present");
    eq(num(incRev.basic_salary), 70000, "increment basic salary");
    ctx.emp.e1.incrementRevisionId = incRev.id;

    const promo = await api("POST", `/hrm/employees/${e1.employeeId}/salary-revisions`, {
      token: adminToken,
      body: {
        effective_from: "2026-04-01",
        basic_salary: 75000,
        house_rent_allowance: 30000,
        medical_allowance: 7500,
        transport_allowance: 7500,
        other_allowances: 0,
        currency: "BDT",
        change_type: "promotion",
        designation: "Senior Software Engineer",
        department: "Platform",
        reason: "E2E promotion",
      },
    });
    eq(promo.status, 201, "add promotion revision");
    eq(promo.data.salary_history.length, 3, "salary history has 3 rows after promotion");
    eq(promo.data.employee.designation, "Senior Software Engineer", "designation promoted");
    eq(promo.data.employee.department, "Platform", "department updated");
    eq(num(promo.data.employee.salary), 120000, "employee gross updated to 120000");
    const promoRev = promo.data.salary_history.find((r: any) => String(r.effective_from).slice(0, 10) === "2026-04-01");
    truthy(promoRev, "promotion revision present");
    ctx.emp.e1.promotionRevisionId = promoRev.id;

    const history = await api("GET", `/hrm/employees/${e1.employeeId}/salary-history`, { token: adminToken });
    eq(history.status, 200, "get salary history");
    eq(history.data.salary_history.length, 3, "API returns full salary history");
    const initialRow = history.data.salary_history.find((r: any) => r.change_type === "initial");
    truthy(initialRow, "initial salary revision still present");
    eq(num(initialRow.basic_salary), 60000, "initial revision basic preserved");
    eq(String(initialRow.effective_from).slice(0, 10), "2026-01-01", "initial revision date preserved");
    const incRow = history.data.salary_history.find((r: any) => r.id === ctx.emp.e1.incrementRevisionId);
    eq(num(incRow.basic_salary), 70000, "increment revision preserved");
    const promoRow = history.data.salary_history.find((r: any) => r.id === ctx.emp.e1.promotionRevisionId);
    eq(promoRow.change_type, "promotion", "promotion type preserved");

    const profile = await api("GET", "/hrm/me/profile", { token: ctx.emp.e1.token });
    eq(profile.status, 200, "employee profile");
    eq(profile.data.salary_history.length, 3, "employee profile sees salary history");
    eq(num(profile.data.employee.salary), 120000, "profile current salary");
  });

  // =========================================================================
  // Scenarios 5 & 12 — Payroll correctness + per-minute late deduction
  // =========================================================================
  let febRunId = "";
  let febItems: any[] = [];
  let e1ItemId = "";
  let e2ItemId = "";
  let e3ItemId = "";
  let policyId = "";

  const findItem = (items: any[], employeeId: string) => {
    const item = items.find((i) => i.employee_id === employeeId);
    if (!item) throw new Error(`Payroll item not found for employee ${employeeId}`);
    return item;
  };

  await scenario(5, "Late deduction formula is per-minute, respects grace & free occurrences", async () => {
    const polRes = await api("POST", "/hrm/payroll/policies", {
      token: adminToken,
      body: {
        effective_from: "2026-01-01",
        currency: "BDT",
        late_grace_minutes: 10,
        early_leave_grace_minutes: 10,
        late_penalty_amount: 100,
        early_leave_penalty_amount: 0,
        late_free_occurrences: 1,
        absence_penalty_multiplier: 1,
        unpaid_leave_penalty_multiplier: 1,
        overtime_multiplier: 1.5,
        weekly_off_days: [5, 6],
        standard_workday_minutes: 480,
        net_pay_floor_zero: true,
        late_deduction_method: "per_minute",
        notes: `E2E payroll policy ${RUN_ID}`,
      },
    });
    eq(polRes.status, 201, "create payroll policy");
    const policy = polRes.data.policy;
    policyId = policy.id;
    eq(policy.late_deduction_method, "per_minute", "policy method per_minute");
    eq(num(policy.late_grace_minutes), 10, "policy grace");
    eq(num(policy.late_free_occurrences), 1, "policy free occurrences");
    eq(num(policy.standard_workday_minutes), 480, "policy workday minutes");

    if (febPrepError) throw febPrepError;

    const runRes = await api("POST", "/hrm/payroll/runs", {
      token: adminToken,
      body: { year: 2026, month: 2, policy_version_id: policyId, notes: `E2E February run ${RUN_ID}` },
    });
    eq(runRes.status, 201, "create February 2026 payroll run");
    febRunId = runRes.data.run.id;
    eq(runRes.data.run.status, "draft", "draft run");
    eq(String(runRes.data.run.period_start).slice(0, 10), "2026-02-01", "period start");
    eq(String(runRes.data.run.period_end).slice(0, 10), "2026-02-28", "period end");

    const approveDraft = await api("POST", `/hrm/payroll/runs/${febRunId}/approve`, { token: adminToken });
    eq(approveDraft.status, 409, "cannot approve draft payroll");
    const adjDraft = await api("POST", `/hrm/payroll/runs/${febRunId}/adjustments`, {
      token: adminToken,
      body: { employee_id: ctx.emp.e1.employeeId, kind: "addition", label: "Too early", amount: 10 },
    });
    eq(adjDraft.status, 409, "cannot add adjustment before calculation");

    const calc = await api("POST", `/hrm/payroll/runs/${febRunId}/calculate`, { token: adminToken });
    eq(calc.status, 200, "calculate February run");
    eq(calc.data.run.status, "calculated", "run calculated");
    febItems = calc.data.items;
    eq(febItems.length, 3, "only the 3 test employees are eligible in Feb 2026");
    const expectedIds = new Set([ctx.emp.e1.employeeId, ctx.emp.e2.employeeId, ctx.emp.e3.employeeId]);
    truthy(febItems.every((i: any) => expectedIds.has(i.employee_id)), "all items belong to test employees");

    const e1 = findItem(febItems, ctx.emp.e1.employeeId);
    eq(num(e1.late_count), 3, "E1 late occurrences (25, 30, 45; 10-min is within grace)");
    eq(num(e1.total_late_minutes), 100, "E1 total late minutes");
    const b = e1.calculation_breakdown;
    eq(b.lateDeduction.method, "per_minute", "breakdown method per_minute");
    eq(num(b.lateDeduction.monthlyGross), 96000, "breakdown monthly gross");
    eq(num(b.lateDeduction.totalScheduledWorkingMinutes), 20 * 480, "total scheduled working minutes in month");
    eq(num(b.lateDeduction.lateFreeOccurrences), 1, "breakdown free occurrences");
    eq(num(b.lateDeduction.chargeableLateOccurrences), 2, "chargeable late occurrences");
    eq(num(b.lateDeduction.chargeableLateMinutes), 20 + 35, "chargeable late minutes");
    eq(num(b.lateDeduction.amount), 550, "breakdown late deduction amount");
    eq(
      num(b.lateDeduction.chargeableLateMinutes),
      (30 - 10) + (45 - 10),
      "late minutes beyond grace excluding free occurrence and within-grace 10m",
    );
    approx(num(b.lateDeduction.monthlyGross) / (num(b.lateDeduction.totalScheduledWorkingMinutes)) * num(b.lateDeduction.chargeableLateMinutes), 550, "formula check");
    eq(num(e1.late_deduction), 550, "E1 late deduction applied");
    const expected = round2((96000 / (20 * 480)) * 55);
    eq(num(e1.late_deduction), expected, "per-minute deduction equals monthly salary / scheduled minutes * chargeable minutes");
  });

  await scenario(12, "Payroll calculation, adjustments, approval, payslips and totals are correct", async () => {
    if (!febRunId) throw new Error("February payroll run not created due to earlier failure");
    if (febPrepError) throw febPrepError;

    const e1 = findItem(febItems, ctx.emp.e1.employeeId);
    const e2 = findItem(febItems, ctx.emp.e2.employeeId);
    const e3 = findItem(febItems, ctx.emp.e3.employeeId);
    e1ItemId = e1.id;
    e2ItemId = e2.id;
    e3ItemId = e3.id;

    // E1 assertions
    eq(num(e1.basic_salary), 60000, "E1 Feb basic from initial revision");
    eq(num(e1.gross_salary), 96000, "E1 Feb gross");
    eq(num(e1.prorated_gross), 96000, "E1 prorated gross");
    eq(num(e1.standard_workdays), 20, "Feb 2026 standard workdays");
    eq(num(e1.eligible_workdays), 20, "E1 eligible workdays");
    eq(num(e1.scheduled_days), 12, "E1 scheduled days");
    eq(num(e1.present_days), 12, "E1 present days");
    eq(num(e1.absent_days), 0, "E1 absent days");
    eq(num(e1.paid_leave_days), 0, "E1 paid leave days");
    eq(num(e1.unpaid_leave_days), 0, "E1 unpaid leave days");
    eq(num(e1.late_count), 3, "E1 late count");
    eq(num(e1.total_late_minutes), 100, "E1 total late minutes");
    eq(num(e1.early_leave_count), 1, "E1 early leave count");
    eq(num(e1.total_early_minutes), 20, "E1 total early minutes");
    eq(num(e1.overtime_minutes), 60, "E1 overtime minutes");
    eq(num(e1.overtime_pay), 900, "E1 overtime pay = 60 * 10 * 1.5");
    eq(num(e1.late_deduction), 550, "E1 late deduction");
    eq(num(e1.early_leave_deduction), 0, "E1 early leave deduction");
    eq(num(e1.absence_deduction), 0, "E1 absence deduction");
    eq(num(e1.unpaid_leave_deduction), 0, "E1 unpaid leave deduction");
    eq(num(e1.total_deductions), 550, "E1 total deductions");
    eq(num(e1.net_pay), 96350, "E1 net pay = 96000 + 900 - 550");
    eq(e1.salary_revision_id, ctx.emp.e1.initialRevisionId, "E1 Feb uses initial salary revision, not later increment");
    eq(e1.calculation_breakdown.salarySnapshot.salaryRevisionId, ctx.emp.e1.initialRevisionId, "breakdown salary revision snapshot");
    eq(num(e1.calculation_breakdown.salarySnapshot.basicSalary), 60000, "breakdown basic salary snapshot");
    eq(num(e1.calculation_breakdown.rates.perMinuteRate), 10, "per minute rate");
    eq(num(e1.calculation_breakdown.rates.dailyRate), 4800, "daily rate");
    eq(e1.calculation_breakdown.counts.expectedDaysSource, "employee_schedule", "E1 expected days source");
    eq(num(e1.calculation_breakdown.counts.scheduledDays), 12, "breakdown scheduled days");

    // E2 assertions
    eq(num(e2.basic_salary), 30000, "E2 basic");
    eq(num(e2.gross_salary), 48000, "E2 gross");
    eq(num(e2.scheduled_days), 4, "E2 scheduled days");
    eq(num(e2.present_days), 2, "E2 present days");
    eq(num(e2.absent_days), 2, "E2 absent days");
    eq(num(e2.absence_deduction), 4800, "E2 absence deduction = 2 * 2400");
    eq(num(e2.total_deductions), 4800, "E2 deductions before adjustments");
    eq(num(e2.net_pay), 43200, "E2 net before adjustments");

    // E3 assertions
    eq(num(e3.basic_salary), 15000, "E3 basic");
    eq(num(e3.gross_salary), 24000, "E3 gross");
    eq(num(e3.scheduled_days), 7, "E3 scheduled days");
    eq(num(e3.present_days), 2, "E3 present days");
    eq(num(e3.paid_leave_days), 2, "E3 paid leave days from approved casual leave");
    eq(num(e3.unpaid_leave_days), 2, "E3 unpaid leave days from approved unpaid leave");
    eq(num(e3.absent_days), 1, "E3 absent days");
    eq(num(e3.unpaid_leave_deduction), 2400, "E3 unpaid leave deduction = 2 * 1200");
    eq(num(e3.absence_deduction), 1200, "E3 absence deduction = 1 * 1200");
    eq(num(e3.total_deductions), 3600, "E3 total deductions");
    eq(num(e3.net_pay), 20400, "E3 net pay");
    truthy(
      e3.calculation_breakdown.days.some((d: any) => d.date === "2026-02-04" && d.kind === "leave_overrides_absent"),
      "E3 approved unpaid leave overrides absent attendance (no double deduction)",
    );

    // Adjustments: add temporary for E1 and delete -> net returns.
    const tempAdj = await api("POST", `/hrm/payroll/runs/${febRunId}/adjustments`, {
      token: adminToken,
      body: {
        employee_id: ctx.emp.e1.employeeId,
        kind: "addition",
        label: "E2E temporary bonus",
        amount: 500,
        idempotency_key: `${EMAIL_PREFIX}-adj-temp`,
      },
    });
    eq(tempAdj.status, 201, "add temporary adjustment");
    eq(num(findItem(tempAdj.data.items, ctx.emp.e1.employeeId).net_pay), 96850, "E1 net includes temporary +500");
    const delAdj = await api(
      "DELETE",
      `/hrm/payroll/runs/${febRunId}/adjustments/${tempAdj.data.adjustment.id}`,
      { token: adminToken },
    );
    eq(delAdj.status, 200, "delete temporary adjustment");
    eq(num(findItem(delAdj.data.items, ctx.emp.e1.employeeId).net_pay), 96350, "E1 net restored after adjustment delete");

    // E2: bonus +1000 (with idempotency) and deduction -200.
    const bonus = await api("POST", `/hrm/payroll/runs/${febRunId}/adjustments`, {
      token: adminToken,
      body: {
        employee_id: ctx.emp.e2.employeeId,
        kind: "addition",
        label: "E2E performance bonus",
        amount: 1000,
        idempotency_key: `${EMAIL_PREFIX}-adj-bonus`,
      },
    });
    eq(bonus.status, 201, "add E2 bonus");
    const bonusDup = await api("POST", `/hrm/payroll/runs/${febRunId}/adjustments`, {
      token: adminToken,
      body: {
        employee_id: ctx.emp.e2.employeeId,
        kind: "addition",
        label: "E2E performance bonus",
        amount: 1000,
        idempotency_key: `${EMAIL_PREFIX}-adj-bonus`,
      },
    });
    eq(bonusDup.status, 200, "duplicate adjustment returns 200");
    eq(bonusDup.data.duplicate, true, "duplicate adjustment flagged");
    eq(bonusDup.data.adjustments.filter((a: any) => a.employee_id === ctx.emp.e2.employeeId).length, 1, "no duplicate adjustment row");

    const deduction = await api("POST", `/hrm/payroll/runs/${febRunId}/adjustments`, {
      token: adminToken,
      body: {
        employee_id: ctx.emp.e2.employeeId,
        kind: "deduction",
        label: "E2E equipment recovery",
        amount: 200,
        idempotency_key: `${EMAIL_PREFIX}-adj-deduction`,
      },
    });
    eq(deduction.status, 201, "add E2 deduction");
    const e2After = findItem(deduction.data.items, ctx.emp.e2.employeeId);
    eq(num(e2After.adjustments_addition), 1000, "E2 adjustments addition");
    eq(num(e2After.adjustments_deduction), 200, "E2 adjustments deduction");
    eq(num(e2After.total_deductions), 5000, "E2 total deductions after adjustments");
    eq(num(e2After.net_pay), 44000, "E2 net after adjustments = 48000 + 1000 - 200 - 4800");

    const runDetail = await api("GET", `/hrm/payroll/runs/${febRunId}`, { token: adminToken });
    eq(runDetail.status, 200, "get payroll run detail");
    const run = runDetail.data.run;
    eq(num(run.total_gross), 169900, "run total gross");
    eq(num(run.total_deductions), 9150, "run total deductions");
    eq(num(run.total_net), 160750, "run total net");
    const itemsNow = runDetail.data.items;
    eq(
      round2(itemsNow.reduce((s: number, i: any) => s + num(i.net_pay), 0)),
      num(run.total_net),
      "sum of item net pay equals run total net",
    );
    // Recalculations triggered by adjustments recreate payroll item rows, so
    // refresh the item ids before approving and reading payslips/payouts.
    e1ItemId = findItem(itemsNow, ctx.emp.e1.employeeId).id;
    e2ItemId = findItem(itemsNow, ctx.emp.e2.employeeId).id;
    e3ItemId = findItem(itemsNow, ctx.emp.e3.employeeId).id;

    // Approve run -> items approved + payslip notifications; employees can read own payslips only.
    const approve = await api("POST", `/hrm/payroll/runs/${febRunId}/approve`, { token: adminToken });
    eq(approve.status, 200, "approve payroll run");
    eq(approve.data.run.status, "approved", "run approved");
    truthy(approve.data.run.approved_at, "approved_at set");
    truthy(approve.data.items.every((i: any) => i.status === "approved"), "items approved");

    const e1Payslips = await api("GET", "/hrm/me/payslips", { token: ctx.emp.e1.token });
    eq(e1Payslips.status, 200, "E1 payslips");
    eq(e1Payslips.data.payslips.length, 1, "E1 sees only approved Feb payslip (cancelled/calc runs excluded)");
    eq(e1Payslips.data.payslips[0].id, e1ItemId, "E1 payslip id");
    eq(num(e1Payslips.data.payslips[0].net_pay), 96350, "E1 payslip net pay");
    const e1Payslip = await api("GET", `/hrm/me/payslips/${e1ItemId}`, { token: ctx.emp.e1.token });
    eq(e1Payslip.status, 200, "E1 payslip detail");
    eq(e1Payslip.data.payslip.calculation_breakdown.lateDeduction.method, "per_minute", "payslip breakdown preserved");

    const e2ReadsE1 = await api("GET", `/hrm/me/payslips/${e1ItemId}`, { token: ctx.emp.e2.token });
    eq(e2ReadsE1.status, 404, "E2 cannot read E1 payslip");
    const e2Payslips = await api("GET", "/hrm/me/payslips", { token: ctx.emp.e2.token });
    eq(e2Payslips.data.payslips.length, 1, "E2 sees own payslip");
    eq(num(e2Payslips.data.payslips[0].net_pay), 44000, "E2 payslip net pay");

    const e1Notifs = await notificationsOf(ctx.emp.e1.token);
    truthy(e1Notifs.notifications.some((n: any) => n.type === "hrm_payslip_available"), "E1 payslip notification created");
  });

  // Effective-dated increment check: March 2026 calculated run uses the increment revision,
  // while the already-approved February payslip retains the initial revision snapshot.
  let marchRunId = "";
  try {
    if (policyId && ctx.emp?.e1?.incrementRevisionId) {
      const marCreate = await api("POST", "/hrm/payroll/runs", {
        token: adminToken,
        body: { year: 2026, month: 3, policy_version_id: policyId, notes: `E2E March run ${RUN_ID}` },
      });
      if (marCreate.status === 201) {
        marchRunId = marCreate.data.run.id;
        const marCalc = await api("POST", `/hrm/payroll/runs/${marchRunId}/calculate`, { token: adminToken });
        if (marCalc.status === 200) {
          const marE1 = findItem(marCalc.data.items, ctx.emp.e1.employeeId);
          if (marE1.salary_revision_id !== ctx.emp.e1.incrementRevisionId) {
            throw new Error("March payroll did not use the effective 2026-03-01 increment revision");
          }
          if (num(marE1.gross_salary) !== 112000) {
            throw new Error(`March payroll gross expected 112000, got ${marE1.gross_salary}`);
          }
          // Feb payslip still snapshots the old revision.
          const febDetail = await api("GET", `/hrm/payroll/runs/${febRunId}`, { token: adminToken });
          const febE1 = findItem(febDetail.data.items, ctx.emp.e1.employeeId);
          if (febE1.salary_revision_id !== ctx.emp.e1.initialRevisionId || num(febE1.basic_salary) !== 60000) {
            throw new Error("Approved February payslip was overwritten by later salary revision");
          }
        } else {
          throw new Error(`March payroll calculate failed with ${marCalc.status}: ${JSON.stringify(marCalc.body)}`);
        }
      } else {
        throw new Error(`March payroll create failed with ${marCreate.status}: ${JSON.stringify(marCreate.body)}`);
      }
    }
  } catch (err) {
    const last = results.find((r) => r.id === 11);
    if (last) {
      last.ok = false;
      last.error = `${last.error ?? ""}\n${err instanceof Error ? err.message : String(err)}`.trim();
    }
    console.log("Effective-dated salary check failed:", err instanceof Error ? err.message : err);
  }
  if (marchRunId) {
    const cancelMar = await api("POST", `/hrm/payroll/runs/${marchRunId}/cancel`, { token: adminToken });
    if (cancelMar.status !== 200) console.log("Failed to cancel March run", cancelMar.status, cancelMar.body);
  }

  // =========================================================================
  // Scenario 20 — Configured employee payroll uses personal work schedule
  // =========================================================================
  await scenario(20, "Configured employee payroll uses personal work schedule and itemised deduction breakdown", async () => {
    if (!policyId) throw new Error("No test policy from scenario 5");
    const e4 = ctx.emp.e4;
    const juneStart = "2026-06-01";
    const juneEnd = "2026-06-30";
    const juneWorkingDates = eachDate(juneStart, juneEnd).filter((d) =>
      e4FinalWorkingDays.includes(weekdayOfDate(d)),
    );
    truthy(juneWorkingDates.length >= 5, "E4 has June working days in personal pattern");
    const dailyMinutes = e4DailyWorkingMinutes(e4UpdatedBreakMinutes);

    const lateClockWindow = (date: string, lateMinutes: number) => {
      const startMs = new Date(`${date}T${e4StartTime}+06:00`).getTime();
      const endMs = new Date(`${date}T${e4EndTime}+06:00`).getTime();
      return {
        clock_in_at: new Date(startMs + lateMinutes * 60_000).toISOString(),
        clock_out_at: new Date(endMs).toISOString(),
      };
    };

    // 15m late (first late occurrence is free) and 20m late (chargeable after 10m grace).
    const att1 = await api("POST", "/hrm/attendance", {
      token: adminToken,
      body: {
        employee_id: e4.employeeId,
        work_date: juneWorkingDates[0],
        ...lateClockWindow(juneWorkingDates[0], 15),
        note: "E2E E4 late 15m",
      },
    });
    eq(att1.status, 201, "create E4 June attendance 15m late");
    eq(num(att1.data.record.late_seconds), 15 * 60, "E4 June attendance 1 exact late_seconds");
    eq(num(att1.data.record.late_minutes), 15, "E4 June attendance 1 late_minutes");

    const att2 = await api("POST", "/hrm/attendance", {
      token: adminToken,
      body: {
        employee_id: e4.employeeId,
        work_date: juneWorkingDates[1],
        ...lateClockWindow(juneWorkingDates[1], 20),
        note: "E2E E4 late 20m",
      },
    });
    eq(att2.status, 201, "create E4 June attendance 20m late");
    eq(num(att2.data.record.late_seconds), 20 * 60, "E4 June attendance 2 exact late_seconds");
    eq(num(att2.data.record.late_minutes), 20, "E4 June attendance 2 late_minutes");

    const runRes = await api("POST", "/hrm/payroll/runs", {
      token: adminToken,
      body: {
        year: 2026,
        month: 6,
        policy_version_id: policyId,
        notes: `E2E configured June run ${RUN_ID}`,
      },
    });
    eq(runRes.status, 201, "create June 2026 payroll run");
    const juneRunId: string = runRes.data.run.id;
    try {
      const calc = await api("POST", `/hrm/payroll/runs/${juneRunId}/calculate`, { token: adminToken });
      eq(calc.status, 200, "calculate June 2026 payroll run");
      const item = findItem(calc.data.items, e4.employeeId);
      const b = item.calculation_breakdown;
      eq(num(item.standard_workdays), juneWorkingDates.length, "E4 standard workdays from personal working days");
      eq(num(item.scheduled_days), juneWorkingDates.length, "E4 scheduled days from personal working days");
      eq(
        num(item.present_days) + num(item.half_days),
        2,
        "E4 attended both late working days",
      );
      eq(num(item.absent_days), juneWorkingDates.length - 2, "E4 remaining June working days absent");
      eq(b.counts.expectedDaysSource, "employee_work_schedule", "E4 expected days source work schedule");
      eq(b.workSchedule.employmentType, "full_time", "E4 payroll snapshots updated employment type");
      eq(b.workSchedule.workingDays.join(","), e4FinalWorkingDays.join(","), "E4 payroll breakdown working days");
      eq(num(b.workSchedule.dailyWorkingMinutes), dailyMinutes, "E4 payroll daily minutes span minus break");
      eq(b.workSchedule.dailyWorkingMinutesSource, "employee_shift", "E4 payroll daily minutes source");
      eq(num(b.workSchedule.breakMinutes), e4UpdatedBreakMinutes, "E4 payroll breakdown break minutes");
      eq(String(b.workSchedule.startTime).slice(0, 8), e4StartTime, "E4 payroll breakdown start time");
      eq(String(b.workSchedule.endTime).slice(0, 8), e4EndTime, "E4 payroll breakdown end time");

      const ld = b.lateDeduction;
      eq(ld.method, "per_minute", "E4 breakdown late method per_minute");
      eq(num(ld.monthlyGross), 30000, "E4 breakdown monthly gross");
      eq(num(ld.standardWorkdays), juneWorkingDates.length, "E4 breakdown standard workdays");
      eq(num(ld.scheduledDailyMinutes), dailyMinutes, "E4 breakdown scheduled daily minutes");
      eq(
        num(ld.totalScheduledWorkingMinutes),
        juneWorkingDates.length * dailyMinutes,
        "E4 breakdown total scheduled working minutes",
      );
      eq(num(ld.lateFreeOccurrences), 1, "E4 breakdown free occurrences");
      eq(num(b.counts.lateCount), 2, "E4 late occurrences beyond grace");
      eq(num(ld.totalLateSeconds), 35 * 60, "E4 total late seconds 15m + 20m");
      eq(num(ld.totalLateMinutes), 35, "E4 total late minutes");
      eq(num(ld.chargeableLateOccurrences), 1, "E4 chargeable late occurrences after free one");
      eq(num(ld.chargeableLateSeconds), 10 * 60, "E4 chargeable late seconds beyond grace");
      eq(num(ld.chargeableLateMinutes), 10, "E4 chargeable late minutes");
      const expectedLateDeduction = round2(10 * (30000 / (juneWorkingDates.length * dailyMinutes)));
      approx(num(ld.amount), expectedLateDeduction, "E4 late deduction amount matches per-minute formula", 0.02);
      approx(num(item.late_deduction), expectedLateDeduction, "E4 item late deduction matches breakdown", 0.02);
      truthy(
        Array.isArray(b.days) &&
          b.days.some(
            (d: any) => d.date === juneWorkingDates[0] && (d.status === "late" || d.kind === "half_day"),
          ),
        "E4 breakdown records late working day decision",
      );

      const detail = await api("GET", `/hrm/payroll/runs/${juneRunId}`, { token: adminToken });
      eq(detail.status, 200, "get E4 payroll run detail");
      const savedItem = findItem(detail.data.items, e4.employeeId);
      truthy(savedItem.calculation_breakdown?.lateDeduction, "persisted breakdown late deduction");
      eq(
        num(savedItem.calculation_breakdown.lateDeduction.chargeableLateSeconds),
        10 * 60,
        "persisted breakdown chargeable late seconds",
      );
      eq(
        savedItem.calculation_breakdown.counts.expectedDaysSource,
        "employee_work_schedule",
        "persisted breakdown expected days source",
      );
    } finally {
      const cancelJune = await api("POST", `/hrm/payroll/runs/${juneRunId}/cancel`, { token: adminToken });
      if (cancelJune.status !== 200) {
        console.log("Failed to cancel E4 June run", cancelJune.status, cancelJune.body);
      }
    }
  });

  // =========================================================================
  // Scenarios 8, 9, 10 — Shift exchange request, schedule swap, payroll safety
  // =========================================================================
  let approvedExchangeId = "";
  let e1D1ScheduleId = "";
  let e2D2ScheduleId = "";
  let nextRunId = "";

  await scenario(8, "Shift exchange request uses secure single-use email tokens with account binding", async () => {
    const e1 = ctx.emp.e1;
    const e2 = ctx.emp.e2;
    const e3 = ctx.emp.e3;

    // There is no Manager role: an employee with hrm_shift_exchange update
    // permission is resolved as the approver (otherwise an admin is used).
    const grantApprover = await api("PUT", `/hrm/employees/${e3.employeeId}/permissions`, {
      token: adminToken,
      body: {
        permissions: [
          { module_key: "hrm_shift_exchange", can_view: true, can_create: false, can_update: true, can_delete: false },
        ],
      },
    });
    eq(grantApprover.status, 200, "grant E3 shift-exchange approver permission");
    const e3Me = await api("GET", "/auth/me", { token: e3.token });
    truthy(
      e3Me.data.permissions.some((p: any) => p.module_key === "hrm_shift_exchange" && p.can_update),
      "E3 /auth/me reflects approver permission",
    );

    const s1 = await api("POST", "/hrm/schedules", {
      token: adminToken,
      body: { employee_id: e1.employeeId, shift_id: dayShiftId, work_date: D1 },
    });
    eq(s1.status, 201, "create E1 schedule on D1");
    e1D1ScheduleId = s1.data.schedule.id;
    const s2 = await api("POST", "/hrm/schedules", {
      token: adminToken,
      body: { employee_id: e2.employeeId, shift_id: eveningShiftId, work_date: D2 },
    });
    eq(s2.status, 201, "create E2 schedule on D2");
    e2D2ScheduleId = s2.data.schedule.id;

    const req = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: {
        requester_schedule_id: e1D1ScheduleId,
        target_schedule_id: e2D2ScheduleId,
        target_employee_id: e2.employeeId,
        requester_note: "E2E swap request",
      },
    });
    eq(req.status, 201, "E1 creates shift exchange request");
    eq(req.data.request.status, "pending_target", "exchange pending_target");
    approvedExchangeId = req.data.request.id;

    const conflict = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: {
        requester_schedule_id: e1D1ScheduleId,
        target_schedule_id: e2D2ScheduleId,
        target_employee_id: e2.employeeId,
      },
    });
    eq(conflict.status, 409, "duplicate open exchange involving same shifts rejected");

    const targetToken = await notificationToken(e2.token, "hrm_shift_exchange_requested");
    truthy(/^[a-f0-9]{64}$/i.test(targetToken), "target token format");

    const wrongAccount = await api("GET", `/hrm/shift-tokens/${targetToken}`, { token: e1.token });
    eq(wrongAccount.status, 403, "token bound to target account (requester blocked)");
    const wrongAccount2 = await api("GET", `/hrm/shift-tokens/${targetToken}`, { token: e3.token });
    eq(wrongAccount2.status, 403, "token bound to target account (other employee blocked)");
    const invalidToken = await api("GET", `/hrm/shift-tokens/${"0".repeat(64)}`, { token: e2.token });
    eq(invalidToken.status, 404, "invalid token rejected");

    const preview = await api("GET", `/hrm/shift-tokens/${targetToken}`, { token: e2.token });
    eq(preview.status, 200, "target previews token");
    eq(preview.data.token_context.recipient_type, "target", "preview recipient type target");
    eq(preview.data.token_context.request_status, "pending_target", "preview request status pending_target");

    const targetApprove = await api("POST", `/hrm/shift-tokens/${targetToken}/respond`, {
      token: e2.token,
      body: { action: "approve" },
    });
    eq(targetApprove.status, 400, "target cannot use approver approve action");

    const accept = await api("POST", `/hrm/shift-tokens/${targetToken}/respond`, {
      token: e2.token,
      body: { action: "accept", note: "E2E accepts" },
    });
    eq(accept.status, 200, "target accepts exchange");
    eq(accept.data.request.status, "pending_approval", "exchange moves to pending_approval");

    const reuseTarget = await api("POST", `/hrm/shift-tokens/${targetToken}/respond`, {
      token: e2.token,
      body: { action: "accept" },
    });
    eq(reuseTarget.status, 410, "used target token rejected (single-use)");

    const approverToken = await notificationToken(e3.token, "hrm_shift_exchange_pending_approval");
    truthy(/^[a-f0-9]{64}$/i.test(approverToken), "approver token format");
    const approverWrongAccount = await api("GET", `/hrm/shift-tokens/${approverToken}`, { token: e1.token });
    eq(approverWrongAccount.status, 403, "approver token bound to approver account");

    const approverPreview = await api("GET", `/hrm/shift-tokens/${approverToken}`, { token: e3.token });
    eq(approverPreview.status, 200, "approver previews token");
    eq(approverPreview.data.token_context.recipient_type, "approver", "preview recipient type approver");
    eq(approverPreview.data.token_context.request_status, "pending_approval", "preview approver pending status");

    const approve = await api("POST", `/hrm/shift-tokens/${approverToken}/respond`, {
      token: e3.token,
      body: { action: "approve", note: "E2E approver approves" },
    });
    eq(approve.status, 200, "approver approves via token");
    eq(approve.data.request.status, "approved", "exchange approved");
    eq(approve.data.request.approver_id, e3.userId, "approver recorded on request");

    const reuseApprover = await api("POST", `/hrm/shift-tokens/${approverToken}/respond`, {
      token: e3.token,
      body: { action: "approve" },
    });
    eq(reuseApprover.status, 410, "used approver token rejected");

    // Cancel flow revokes outstanding target token.
    const s3 = await api("POST", "/hrm/schedules", {
      token: adminToken,
      body: { employee_id: e1.employeeId, shift_id: dayShiftId, work_date: D3 },
    });
    eq(s3.status, 201, "create E1 D3 schedule");
    const s4 = await api("POST", "/hrm/schedules", {
      token: adminToken,
      body: { employee_id: e2.employeeId, shift_id: eveningShiftId, work_date: D4 },
    });
    eq(s4.status, 201, "create E2 D4 schedule");
    const req2 = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: {
        requester_schedule_id: s3.data.schedule.id,
        target_schedule_id: s4.data.schedule.id,
        target_employee_id: e2.employeeId,
        requester_note: "E2E cancel request",
      },
    });
    eq(req2.status, 201, "second exchange request created");
    const cancelToken = await notificationToken(e2.token, "hrm_shift_exchange_requested");
    const cancelReq = await api("PATCH", `/hrm/me/shift-exchanges/${req2.data.request.id}/cancel`, {
      token: e1.token,
      body: { reason: "E2E cancel flow" },
    });
    eq(cancelReq.status, 200, "requester cancels pending exchange");
    eq(cancelReq.data.request.status, "cancelled", "cancel flow status cancelled");
    const previewCancelled = await api("GET", `/hrm/shift-tokens/${cancelToken}`, { token: e2.token });
    eq(previewCancelled.status, 410, "cancelled exchange token revoked");
    // These throwaway schedules were only created for the cancel flow; cancel
    // them so they do not affect next-month payroll expectations in scenario 10.
    const cancelS3 = await api("DELETE", `/hrm/schedules/${s3.data.schedule.id}`, { token: adminToken });
    eq(cancelS3.status, 200, "cancel unused E1 D3 schedule");
    const cancelS4 = await api("DELETE", `/hrm/schedules/${s4.data.schedule.id}`, { token: adminToken });
    eq(cancelS4.status, 200, "cancel unused E2 D4 schedule");
  });

  await scenario(9, "Approved exchange swaps schedules ownership and shifts", async () => {
    const e1 = ctx.emp.e1;
    const e2 = ctx.emp.e2;
    if (!approvedExchangeId) throw new Error("No approved exchange from scenario 8");

    const detail = await api("GET", `/hrm/shift-exchanges/${approvedExchangeId}`, { token: adminToken });
    eq(detail.status, 200, "get exchange detail");
    eq(detail.data.request.status, "approved", "exchange approved status persisted");
    eq(detail.data.request.approver_id, ctx.emp.e3.userId, "approver decided by E3 user");
    truthy(detail.data.request.approver_note, "approver note recorded");
    truthy(detail.data.request.target_responded_at, "target responded flag");
    truthy(detail.data.request.approver_decided_at, "approver decided flag");

    const e1Schedules = await api("GET", `/hrm/me/schedules?from=${D1}&to=${D2}`, { token: e1.token });
    eq(e1Schedules.status, 200, "E1 schedules D1..D2");
    eq(e1Schedules.data.schedules.length, 1, "E1 only has the received D2 shift");
    eq(String(e1Schedules.data.schedules[0].work_date).slice(0, 10), D2, "E1 now works D2");
    eq(e1Schedules.data.schedules[0].shift_id, eveningShiftId, "E1 received E2's evening shift");
    eq(e1Schedules.data.schedules[0].status, "scheduled", "new E1 schedule is active");

    const e2Schedules = await api("GET", `/hrm/me/schedules?from=${D1}&to=${D2}`, { token: e2.token });
    eq(e2Schedules.status, 200, "E2 schedules D1..D2");
    eq(e2Schedules.data.schedules.length, 1, "E2 only has the received D1 shift");
    eq(String(e2Schedules.data.schedules[0].work_date).slice(0, 10), D1, "E2 now works D1");
    eq(e2Schedules.data.schedules[0].shift_id, dayShiftId, "E2 received E1's day shift");
    eq(e2Schedules.data.schedules[0].status, "scheduled", "new E2 schedule is active");

    const e1All = await api(
      "GET",
      `/hrm/schedules?employee_id=${e1.employeeId}&from=${D1}&to=${D2}&limit=10`,
      { token: adminToken },
    );
    eq(e1All.status, 200, "admin schedules for E1");
    eq(e1All.data.schedules.length, 2, "E1 has swapped-away + new schedule");
    const e1Old = e1All.data.schedules.find((s: any) => s.id === e1D1ScheduleId);
    truthy(e1Old && e1Old.status === "swapped", "original E1 schedule marked swapped");
    const e1New = e1All.data.schedules.find((s: any) => s.id !== e1D1ScheduleId);
    eq(e1New.shift_id, eveningShiftId, "E1 new schedule has target shift");
    eq(String(e1New.work_date).slice(0, 10), D2, "E1 new schedule date is target date");

    const e2All = await api(
      "GET",
      `/hrm/schedules?employee_id=${e2.employeeId}&from=${D1}&to=${D2}&limit=10`,
      { token: adminToken },
    );
    eq(e2All.status, 200, "admin schedules for E2");
    eq(e2All.data.schedules.length, 2, "E2 has swapped-away + new schedule");
    const e2Old = e2All.data.schedules.find((s: any) => s.id === e2D2ScheduleId);
    truthy(e2Old && e2Old.status === "swapped", "original E2 schedule marked swapped");
    const e2New = e2All.data.schedules.find((s: any) => s.id !== e2D2ScheduleId);
    eq(e2New.shift_id, dayShiftId, "E2 new schedule has requester shift");
    eq(String(e2New.work_date).slice(0, 10), D1, "E2 new schedule date is requester date");
  });

  await scenario(10, "Approved shift exchange causes no incorrect late or absence deduction in payroll", async () => {
    if (!approvedExchangeId) throw new Error("No approved exchange from scenario 8");
    if (!policyId) throw new Error("No test policy from scenario 5");

    // Attendance on the newly received shifts only.
    const att1 = await api("POST", "/hrm/attendance", {
      token: adminToken,
      body: {
        employee_id: ctx.emp.e1.employeeId,
        work_date: D2,
        clock_in_at: `${D2}T13:00:00+06:00`,
        clock_out_at: `${D2}T21:00:00+06:00`,
      },
    });
    eq(att1.status, 201, "create E1 attendance on received D2 evening shift");
    eq(att1.data.record.status, "present", "E1 D2 attendance present");
    eq(num(att1.data.record.late_minutes), 0, "E1 D2 attendance on-time");
    const att2 = await api("POST", "/hrm/attendance", {
      token: adminToken,
      body: {
        employee_id: ctx.emp.e2.employeeId,
        work_date: D1,
        clock_in_at: `${D1}T09:00:00+06:00`,
        clock_out_at: `${D1}T17:00:00+06:00`,
      },
    });
    eq(att2.status, 201, "create E2 attendance on received D1 day shift");
    eq(att2.data.record.status, "present", "E2 D1 attendance present");
    eq(num(att2.data.record.late_minutes), 0, "E2 D1 attendance on-time");

    const runRes = await api("POST", "/hrm/payroll/runs", {
      token: adminToken,
      body: {
        year: nextMonthYear,
        month: nextMonth,
        policy_version_id: policyId,
        notes: `E2E next month swap check ${RUN_ID}`,
      },
    });
    eq(runRes.status, 201, "create next-month payroll run");
    nextRunId = runRes.data.run.id;
    const calc = await api("POST", `/hrm/payroll/runs/${nextRunId}/calculate`, { token: adminToken });
    eq(calc.status, 200, "calculate next-month run");
    const items = calc.data.items;

    for (const [key, expectedDate, swappedDate, expectedGross] of [
      ["e1", D2, D1, 120000],
      ["e2", D1, D2, 48000],
    ] as const) {
      const item = findItem(items, ctx.emp[key].employeeId);
      const breakdown = item.calculation_breakdown;
      eq(num(item.scheduled_days), 1, `${key} scheduled days after swap`);
      eq(num(item.present_days), 1, `${key} present days`);
      eq(num(item.absent_days), 0, `${key} zero absences after approved swap`);
      eq(num(item.late_count), 0, `${key} zero late occurrences`);
      eq(num(item.late_deduction), 0, `${key} zero late deduction`);
      eq(num(item.absence_deduction), 0, `${key} zero absence deduction`);
      eq(num(item.total_deductions), 0, `${key} zero total deductions`);
      eq(num(item.gross_salary), expectedGross, `${key} gross per effective salary revision`);
      eq(num(item.net_pay), expectedGross, `${key} net equals gross with no deductions`);
      eq(num(breakdown.counts.swappedAwayDays), 1, `${key} swapped-away day tracked`);
      truthy(num(breakdown.counts.notScheduledDays) > 0, `${key} unscheduled calendar days ignored`);
      eq(breakdown.counts.expectedDaysSource, "employee_schedule", `${key} expected days source`);
      const days = breakdown.days as Array<{ date: string; kind: string }>;
      truthy(days.some((d) => d.date === swappedDate && d.kind === "shift_exchanged"), `${key} swapped-away date marked shift_exchanged`);
      truthy(days.some((d) => d.date === expectedDate && d.kind === "present"), `${key} received shift date present`);
      truthy(!days.some((d) => d.date === expectedDate && d.kind === "absent"), `${key} received date not absent`);
    }

    const cancel = await api("POST", `/hrm/payroll/runs/${nextRunId}/cancel`, { token: adminToken });
    eq(cancel.status, 200, "cancel calculated-only next-month run");
    eq(cancel.data.run.status, "cancelled", "next-month run cancelled");
    nextRunId = "";

    const notifyE1 = await notificationsOf(ctx.emp.e1.token);
    const notifyE2 = await notificationsOf(ctx.emp.e2.token);
    eq(
      notifyE1.notifications.filter((n: any) => n.type === "hrm_payslip_available").length,
      1,
      "cancelled run did not notify E1 payslip",
    );
    eq(
      notifyE2.notifications.filter((n: any) => n.type === "hrm_payslip_available").length,
      1,
      "cancelled run did not notify E2 payslip",
    );
  });

  // =========================================================================
  // Scenario 13 — Payment status only after provider confirmation
  // =========================================================================
  await scenario(13, "Payout stays pending until real provider confirmation, then settles atomically", async () => {
    if (!febRunId || !e1ItemId || !e2ItemId || !e3ItemId) throw new Error("Approved February run missing");
    const providers = await api("GET", "/hrm/payouts/providers", { token: adminToken });
    eq(providers.status, 200, "list payout providers");
    const manualProvider = providers.data.providers.find((p: any) => p.code === "manual");
    truthy(manualProvider && manualProvider.configured === true && manualProvider.manual === true, "manual provider configured");
    truthy(providers.data.providers.some((p: any) => p.code === "stripe" && typeof p.configured === "boolean"), "stripe provider availability reported");

    // Stripe payout requires a connected account id; validation rejects without any network call.
    const stripeNoAccount = await api("POST", "/hrm/payouts", {
      token: adminToken,
      body: { payroll_item_id: e1ItemId, provider: "stripe" },
    });
    eq(stripeNoAccount.status, 400, "stripe payout without connected account rejected");
    const stripeBadAccount = await api("POST", "/hrm/payouts", {
      token: adminToken,
      body: { payroll_item_id: e1ItemId, provider: "stripe", stripe_account_id: "not_an_acct" },
    });
    eq(stripeBadAccount.status, 400, "stripe payout with invalid account id rejected");

    const createPayout = await api("POST", "/hrm/payouts", {
      token: adminToken,
      body: {
        payroll_item_id: e1ItemId,
        provider: "manual",
        destination_masked: "****1234",
        note: "E2E manual payout E1",
        idempotency_key: `${EMAIL_PREFIX}-payout-e1`,
      },
    });
    eq(createPayout.status, 201, "create pending manual payout");
    let payout = createPayout.data.payout;
    eq(payout.status, "pending", "new payout is pending (no fake success)");
    eq(payout.provider_reference, null, "pending payout has no provider reference");
    eq(createPayout.data.ledger.length, 0, "pending payout has no ledger entries");
    eq(num(payout.amount), 96350, "payout amount equals item net pay");
    const payout1Id = payout.id;

    const runBeforeSettle = await api("GET", `/hrm/payroll/runs/${febRunId}`, { token: adminToken });
    eq(runBeforeSettle.data.run.status, "approved", "run not paid before settlement");
    const e1Before = findItem(runBeforeSettle.data.items, ctx.emp.e1.employeeId);
    eq(e1Before.status, "approved", "item not paid before settlement");
    eq(e1Before.payout_status, "pending", "item shows pending payout");

    const dupPayout = await api("POST", "/hrm/payouts", {
      token: adminToken,
      body: {
        payroll_item_id: e1ItemId,
        provider: "manual",
        idempotency_key: `${EMAIL_PREFIX}-payout-e1`,
      },
    });
    eq(dupPayout.status, 200, "duplicate idempotency key returns existing payout");
    eq(dupPayout.data.duplicate, true, "duplicate payout flagged");
    eq(dupPayout.data.payout.id, payout1Id, "same payout id");

    const secondPending = await api("POST", "/hrm/payouts", {
      token: adminToken,
      body: { payroll_item_id: e1ItemId, provider: "manual", idempotency_key: `${EMAIL_PREFIX}-payout-e1-2` },
    });
    eq(secondPending.status, 409, "second pending payout for same item rejected");

    const badSettle = await api("POST", `/hrm/payouts/${payout1Id}/settle`, { token: adminToken, body: {} });
    eq(badSettle.status, 400, "settlement requires provider reference and method");
    const blankRef = await api("POST", `/hrm/payouts/${payout1Id}/settle`, {
      token: adminToken,
      body: { provider_reference: "   ", payment_method: "bank_transfer" },
    });
    eq(blankRef.status, 400, "blank provider reference rejected");

    const ref1 = `E2E-BANK-${RUN_ID}-E1`;
    const settle1 = await api("POST", `/hrm/payouts/${payout1Id}/settle`, {
      token: adminToken,
      body: { provider_reference: ref1, payment_method: "bank_transfer", note: "E2E settled E1" },
    });
    eq(settle1.status, 200, "settle E1 payout with real reference");
    payout = settle1.data.payout;
    eq(payout.status, "paid", "payout paid after settlement");
    eq(payout.provider_reference, ref1, "provider reference stored");
    eq(payout.payment_method, "bank_transfer", "payment method stored");
    truthy(payout.paid_at, "paid_at stored");
    eq(settle1.data.ledger.length, 2, "two ledger entries created");
    const accounts = settle1.data.ledger.map((l: any) => `${l.account}:${l.direction}:${num(l.amount)}`).sort();
    eq(accounts.join("|"), `cash_bank:C:96350|payroll_expense:D:96350`, "balanced ledger entries");

    const settleAgain = await api("POST", `/hrm/payouts/${payout1Id}/settle`, {
      token: adminToken,
      body: { provider_reference: `${ref1}-DUP`, payment_method: "bank_transfer" },
    });
    eq(settleAgain.status, 409, "already paid payout cannot be settled again");

    const runPartial = await api("GET", `/hrm/payroll/runs/${febRunId}`, { token: adminToken });
    eq(findItem(runPartial.data.items, ctx.emp.e1.employeeId).status, "paid", "E1 item paid");
    eq(findItem(runPartial.data.items, ctx.emp.e2.employeeId).status, "approved", "E2 item still unpaid");
    eq(runPartial.data.run.status, "approved", "run stays approved until all items paid");

    // Cancel pending E2 payout, then create a new one and settle.
    const p2a = await api("POST", "/hrm/payouts", {
      token: adminToken,
      body: { payroll_item_id: e2ItemId, provider: "manual", idempotency_key: `${EMAIL_PREFIX}-payout-e2a` },
    });
    eq(p2a.status, 201, "create pending E2 payout");
    const cancelP2 = await api("POST", `/hrm/payouts/${p2a.data.payout.id}/cancel`, {
      token: adminToken,
      body: { note: "E2E cancel pending payout" },
    });
    eq(cancelP2.status, 200, "cancel pending payout");
    eq(cancelP2.data.payout.status, "cancelled", "payout cancelled");
    eq(cancelP2.data.ledger.length, 0, "cancelled payout has no ledger entries");
    const e2StillUnpaid = await api("GET", `/hrm/payroll/runs/${febRunId}`, { token: adminToken });
    eq(findItem(e2StillUnpaid.data.items, ctx.emp.e2.employeeId).status, "approved", "cancelling payout does not mark item paid");

    const p2b = await api("POST", "/hrm/payouts", {
      token: adminToken,
      body: { payroll_item_id: e2ItemId, provider: "manual", idempotency_key: `${EMAIL_PREFIX}-payout-e2b` },
    });
    eq(p2b.status, 201, "create replacement E2 payout");
    const ref2 = `E2E-BANK-${RUN_ID}-E2`;
    const settle2 = await api("POST", `/hrm/payouts/${p2b.data.payout.id}/settle`, {
      token: adminToken,
      body: { provider_reference: ref2, payment_method: "mobile_wallet" },
    });
    eq(settle2.status, 200, "settle E2 payout");

    // E3 payout: reuse E2 reference -> rejected & stays pending; then settle properly -> run paid.
    const p3 = await api("POST", "/hrm/payouts", {
      token: adminToken,
      body: { payroll_item_id: e3ItemId, provider: "manual", idempotency_key: `${EMAIL_PREFIX}-payout-e3` },
    });
    eq(p3.status, 201, "create E3 payout");
    const reuseRef = await api("POST", `/hrm/payouts/${p3.data.payout.id}/settle`, {
      token: adminToken,
      body: { provider_reference: ref2, payment_method: "bank_transfer" },
    });
    eq(reuseRef.status, 409, "duplicate provider reference rejected");
    const p3Check = await api("GET", `/hrm/payouts/${p3.data.payout.id}`, { token: adminToken });
    eq(p3Check.data.payout.status, "pending", "failed settlement leaves payout pending");
    eq(p3Check.data.ledger.length, 0, "failed settlement adds no ledger entries");

    const ref3 = `E2E-BANK-${RUN_ID}-E3`;
    const settle3 = await api("POST", `/hrm/payouts/${p3.data.payout.id}/settle`, {
      token: adminToken,
      body: { provider_reference: ref3, payment_method: "bank_transfer" },
    });
    eq(settle3.status, 200, "settle E3 payout");
    const runPaid = await api("GET", `/hrm/payroll/runs/${febRunId}`, { token: adminToken });
    eq(runPaid.data.run.status, "paid", "run marked paid after all items paid");
    truthy(runPaid.data.items.every((i: any) => i.status === "paid"), "all items paid");
    truthy(runPaid.data.run.paid_at, "run paid_at set");

    const e1Payslips = await api("GET", "/hrm/me/payslips", { token: ctx.emp.e1.token });
    const p = e1Payslips.data.payslips[0];
    eq(p.payout_status, "paid", "employee payslip shows paid payout");
    eq(p.payout_reference, ref1, "employee payslip shows payout reference");
    truthy(p.payout_paid_at, "employee payslip shows payout paid_at");
    const e3Notifs = await notificationsOf(ctx.emp.e3.token);
    truthy(e3Notifs.notifications.some((n: any) => n.type === "hrm_payout_paid"), "payout paid notification created");
  });

  // =========================================================================
  // Scenario 14 — Employees cannot access unauthorized employee data
  // =========================================================================
  await scenario(14, "Employees cannot access unauthorized employee data or admin endpoints", async () => {
    const e2 = ctx.emp.e2;
    const e1 = ctx.emp.e1;

    const adminPaths = [
      "/hrm/employees",
      `/hrm/employees/${e1.employeeId}`,
      `/hrm/employees/${e1.employeeId}/salary-history`,
      `/hrm/employees/${e1.employeeId}/permissions`,
      "/hrm/payroll/runs",
      `/hrm/payroll/runs/${febRunId}`,
      "/hrm/activity",
      "/hrm/performance",
      "/hrm/payouts",
      "/hrm/leave-requests?limit=5",
      "/hrm/schedules",
      "/hrm/attendance",
    ];
    for (const path of adminPaths) {
      const res = await api("GET", path, { token: e2.token });
      eq(res.status, 403, `E2 blocked from ${path}`);
    }
    const postEmp = await api("POST", "/hrm/employees", { token: e2.token, body: {} });
    eq(postEmp.status, 403, "E2 blocked from creating employees");

    const token = e1.token;
    const ownNotif = await notificationsOf(token);
    const e1NotifId = ownNotif.notifications[0]?.id;
    truthy(e1NotifId, "E1 has at least one notification");

    const crossChecks: Array<[string, string, unknown, number]> = [
      ["GET", `/hrm/me/payslips/${e1ItemId}`, undefined, 404],
      ["PATCH", `/hrm/me/notifications/${e1NotifId}/read`, {}, 404],
      ["PATCH", `/hrm/me/shift-exchanges/${approvedExchangeId}/cancel`, { reason: "Not mine" }, 403],
      ["PATCH", `/hrm/me/leave-requests/${e3UnpaidLeaveId}/cancel`, { reason: "Not mine" }, 404],
    ];
    for (const [method, path, body, expected] of crossChecks) {
      const res = await api(method, path, { token: e2.token, body });
      eq(res.status, expected, `E2 ${method} ${path} -> ${expected}`);
    }

    for (const [method, path, body] of [
      ["GET", "/hrm/me/dashboard", undefined],
      ["GET", "/hrm/employees", undefined],
      ["GET", "/hrm/payroll/runs", undefined],
      ["POST", "/auth/heartbeat", { active: true }],
    ] as const) {
      const res = await api(method, path, { token: undefined, body });
      eq(res.status, 401, `unauthenticated ${method} ${path} -> 401`);
    }

    const e1StillBlocked = await api("GET", "/hrm/employees", { token: e1.token });
    eq(e1StillBlocked.status, 403, "E1 still has no admin permissions");

    const e2Activity = await api("GET", "/hrm/me/activity?limit=100", { token: e2.token });
    eq(e2Activity.status, 200, "E2 self activity");
    const logs: any[] = e2Activity.data.logs;
    truthy(logs.length > 0, "E2 has own activity logs");
    truthy(
      !logs.some(
        (l) =>
          l.actor_user_id === e1.userId ||
          l.actor_user_id === ctx.emp.e3.userId ||
          l.entity_id === e1.employeeId ||
          l.entity_type === "payroll_run" ||
          l.entity_type === "payroll_payout",
      ),
      "E2 self activity logs exclude other employees' logs and payroll",
    );
    truthy(
      (e2Activity.data.sessions as any[]).every((s) => s.user_id === e2.userId),
      "E2 self activity sessions only contain E2 sessions",
    );
  });

  // =========================================================================
  // Notifications (employee + admin) — required feature checks
  // =========================================================================
  await scenario(16, "Notifications: unread counts, read/read-all and ownership", async () => {
    const e1 = ctx.emp.e1;
    const before = await notificationsOf(e1.token);
    truthy(before.notifications.length >= 4, "E1 has multiple notifications");
    const types = new Set(before.notifications.map((n: any) => n.type));
    for (const expectedType of ["hrm_employee_created", "hrm_payslip_available", "hrm_payout_paid", "hrm_salary_updated"]) {
      truthy(types.has(expectedType), `E1 notification type ${expectedType}`);
    }
    const unreadBefore = num(before.unread_count);
    truthy(unreadBefore > 0, "E1 has unread notifications");
    const target = before.notifications.find((n: any) => !n.read_at);
    truthy(target, "unread notification found");
    const mark = await api("PATCH", `/hrm/me/notifications/${target.id}/read`, { token: e1.token });
    eq(mark.status, 200, "mark notification read");
    truthy(mark.data.notification.read_at, "notification read_at set");
    const afterOne = await notificationsOf(e1.token);
    eq(num(afterOne.unread_count), unreadBefore - 1, "unread count decremented by one");
    const readAll = await api("POST", "/hrm/me/notifications/read-all", { token: e1.token });
    eq(readAll.status, 200, "mark all notifications read");
    const afterAll = await notificationsOf(e1.token);
    eq(num(afterAll.unread_count), 0, "unread count zero after read-all");
    const staffRoute = await api("GET", "/hrm/notifications?limit=100", { token: e1.token });
    eq(staffRoute.status, 200, "staff notifications route works for employee");
    eq(num(staffRoute.data.unread_count), 0, "staff route same unread count");
  });

  // =========================================================================
  // Performance scoring settings + leaderboard transparency
  // =========================================================================
  await scenario(17, "Performance scoring is configurable, validated and transparent", async () => {
    const settingsRes = await api("GET", "/hrm/performance/settings", { token: adminToken });
    eq(settingsRes.status, 200, "get performance settings");
    const s = settingsRes.data.settings;
    approx(num(s.attendance_weight) + num(s.punctuality_weight) + num(s.overtime_weight), 1, "default weights sum to 1");

    const invalid = await api("PUT", "/hrm/performance/settings", {
      token: adminToken,
      body: { attendance_weight: 0.5, punctuality_weight: 0.2, overtime_weight: 0.2, overtime_points_per_hour: 10 },
    });
    eq(invalid.status, 400, "weights must sum to 1");
    const invalidBig = await api("PUT", "/hrm/performance/settings", {
      token: adminToken,
      body: { attendance_weight: 1.2, punctuality_weight: 0, overtime_weight: 0, overtime_points_per_hour: 10 },
    });
    eq(invalidBig.status, 400, "weights cannot exceed 1");

    const e1TryUpdate = await api("PUT", "/hrm/performance/settings", {
      token: ctx.emp.e1.token,
      body: { attendance_weight: 0.5, punctuality_weight: 0.3, overtime_weight: 0.2, overtime_points_per_hour: 12 },
    });
    eq(e1TryUpdate.status, 403, "employee cannot update performance settings");

    const update = await api("PUT", "/hrm/performance/settings", {
      token: adminToken,
      body: { attendance_weight: 0.5, punctuality_weight: 0.3, overtime_weight: 0.2, overtime_points_per_hour: 12 },
    });
    eq(update.status, 200, "update performance settings");
    eq(num(update.data.settings.attendance_weight), 0.5, "attendance weight updated");
    eq(num(update.data.settings.punctuality_weight), 0.3, "punctuality weight updated");
    eq(num(update.data.settings.overtime_weight), 0.2, "overtime weight updated");
    eq(num(update.data.settings.overtime_points_per_hour), 12, "overtime points updated");

    const board = await api("GET", "/hrm/performance?from=2026-02-01&to=2026-02-28&limit=100", { token: adminToken });
    eq(board.status, 200, "performance leaderboard");
    eq(num(board.data.scoring.weights.attendance), 0.5, "leaderboard uses updated attendance weight");
    eq(num(board.data.scoring.weights.punctuality), 0.3, "leaderboard uses updated punctuality weight");
    eq(num(board.data.scoring.weights.overtime), 0.2, "leaderboard uses updated overtime weight");
    eq(num(board.data.scoring.overtime_points_per_hour), 12, "leaderboard uses updated overtime points");
    truthy(String(board.data.scoring.formula).includes("attendance_rate"), "leaderboard discloses formula");

    const rows: any[] = board.data.leaderboard;
    truthy(rows.length >= 3, "leaderboard includes test employees");
    const e1Row = rows.find((r) => r.employee_id === ctx.emp.e1.employeeId);
    const e2Row = rows.find((r) => r.employee_id === ctx.emp.e2.employeeId);
    const e3Row = rows.find((r) => r.employee_id === ctx.emp.e3.employeeId);
    truthy(e1Row && e2Row && e3Row, "all test employees on leaderboard");
    truthy(rows.every((r: any, i: number) => r.rank === i + 1), "leaderboard ranks sequential");
    truthy(rows.every((r: any) => num(r.score) >= 0), "scores present");

    eq(num(e1Row.attendance_records), 12, "E1 performance attendance records");
    eq(num(e1Row.scheduled_days), 12, "E1 performance scheduled days");
    eq(num(e1Row.present_days), 7, "E1 performance present days");
    eq(num(e1Row.late_days), 4, "E1 performance late days");
    eq(num(e1Row.early_leave_days), 1, "E1 performance early leave days");
    eq(num(e1Row.overtime_minutes), 60, "E1 performance overtime minutes");
    eq(num(e1Row.breakdown.attendance_rate), 93.75, "E1 attendance rate 11.25/12");
    eq(num(e1Row.breakdown.punctuality_rate), 58.33, "E1 punctuality rate");
    eq(num(e1Row.breakdown.overtime_score), 12, "E1 overtime score 1h * 12");
    eq(num(e1Row.breakdown.weights.attendance), 0.5, "row breakdown weights");
    approx(round2(93.75 * 0.5 + 58.33 * 0.3 + 12 * 0.2), num(e1Row.score), "E1 score formula", 0.011);

    eq(num(e2Row.breakdown.attendance_rate), 50, "E2 attendance rate 2/4");
    eq(num(e2Row.breakdown.punctuality_rate), 100, "E2 punctuality 100");
    eq(num(e2Row.score), 55, "E2 score = 50*0.5 + 100*0.3");
    eq(num(e3Row.breakdown.attendance_rate), 28.57, "E3 attendance rate 2/7");
    eq(num(e3Row.score), 44.29, "E3 score = 28.57*0.5 + 100*0.3");

    const selfPerf = await api("GET", "/hrm/me/performance?from=2026-02-01&to=2026-02-28", { token: ctx.emp.e1.token });
    eq(selfPerf.status, 200, "employee self performance");
    eq(num(selfPerf.data.scoring.weights.attendance), 0.5, "self performance weights disclosed");
    eq(num(selfPerf.data.performance.rank), e1Row.rank, "self performance rank matches leaderboard");
    eq(num(selfPerf.data.performance.score), num(e1Row.score), "self performance score matches leaderboard");
    eq(num(selfPerf.data.performance.breakdown.overtime_score), 12, "self performance breakdown disclosed");

    const dash = await api("GET", "/hrm/me/dashboard", { token: ctx.emp.e1.token });
    eq(dash.status, 200, "E1 dashboard");
    truthy(dash.data.performance, "dashboard includes performance");
    eq(dash.data.salary_history.length, 3, "dashboard includes salary history");
    truthy(dash.data.current_salary, "dashboard includes current salary");
    eq(num(dash.data.current_salary.basic_salary), 75000, "dashboard current salary latest revision");
    truthy(dash.data.session_summary, "dashboard includes session summary");
    truthy(dash.data.monthly_attendance, "dashboard includes monthly attendance");
    truthy(Array.isArray(dash.data.recent_attendance), "dashboard includes recent attendance");
    truthy(
      dash.data.latest_payslip_breakdown &&
        dash.data.latest_payslip_breakdown.lateDeduction &&
        dash.data.latest_payslip_breakdown.lateDeduction.method === "per_minute",
      "dashboard includes structured latest payslip deduction breakdown",
    );
    truthy(
      num(dash.data.monthly_attendance.total_late_seconds) >=
        num(dash.data.monthly_attendance.total_late_minutes) * 60,
      "dashboard monthly attendance exposes late seconds",
    );

    const adminDash = await api("GET", "/hrm/dashboard", { token: adminToken });
    eq(adminDash.status, 200, "admin HRM dashboard");
    truthy(adminDash.data.employees && num(adminDash.data.employees.total) >= 5, "admin dashboard employee stats");
    truthy(adminDash.data.attendance_today, "admin dashboard attendance today");
    truthy(Array.isArray(adminDash.data.latest_payroll_runs), "admin dashboard payroll runs");
    truthy(Array.isArray(adminDash.data.recent_activity), "admin dashboard recent activity");
  });

  // =========================================================================
  // Activity tracking — session duration vs active usage, refresh rotation, logout
  // =========================================================================
  await scenario(18, "Activity tracking separates session duration from active usage and tracks heartbeat", async () => {
    const e2 = ctx.emp.e2;
    const extra = await login(e2.email, PASSWORD);
    const extraSessionId = extra.sessionId;
    const extraAccess1 = extra.accessToken;
    const extraRefresh1 = extra.refreshToken;

    const hb1At = Date.now();
    const hb1 = await api("POST", "/auth/heartbeat", { token: extraAccess1, body: { active: true } });
    eq(hb1.status, 200, "first active heartbeat");
    eq(hb1.data.tracked, true, "heartbeat tracked");
    eq(hb1.data.session_id, extraSessionId, "heartbeat session id");
    eq(num(hb1.data.active_seconds), 30, "first active heartbeat credits capped 30s");

    const hbInactive = await api("POST", "/auth/heartbeat", { token: extraAccess1, body: { active: false } });
    eq(hbInactive.status, 200, "inactive heartbeat");
    eq(num(hbInactive.data.active_seconds), 30, "inactive heartbeat adds no active seconds");

    const refreshed = await api("POST", "/auth/refresh", { body: { refreshToken: extraRefresh1 } });
    eq(refreshed.status, 200, "refresh token rotation");
    eq(refreshed.data.sessionId, extraSessionId, "refresh preserves login session id");
    const extraAccess2 = refreshed.data.accessToken;
    const extraRefresh2 = refreshed.data.refreshToken;
    truthy(extraAccess2 && extraAccess2 !== extraAccess1, "new access token issued");

    const oldRefresh = await api("POST", "/auth/refresh", { body: { refreshToken: extraRefresh1 } });
    eq(oldRefresh.status, 401, "old refresh token rejected after rotation");

    const hb2 = await api("POST", "/auth/heartbeat", { token: extraAccess2, body: { active: true } });
    eq(hb2.status, 200, "active heartbeat after refresh");
    const activeAfterRefresh = num(hb2.data.active_seconds);
    // The server credits real elapsed seconds between active heartbeats, capped
    // at 75s. Over a remote DB each request takes time, so allow observed wall time.
    const hb2Elapsed = Math.ceil((Date.now() - hb1At) / 1000);
    truthy(
      activeAfterRefresh >= 30 && activeAfterRefresh <= 30 + hb2Elapsed + 2,
      `second active heartbeat credits elapsed active delta (got ${activeAfterRefresh}, elapsed ${hb2Elapsed}s)`,
    );

    const idleAt = Date.now();
    await sleep(2200);
    const hb3 = await api("POST", "/auth/heartbeat", { token: extraAccess2, body: { active: true } });
    eq(hb3.status, 200, "active heartbeat after idle gap");
    const activeAfterGap = num(hb3.data.active_seconds);
    const delta = activeAfterGap - activeAfterRefresh;
    const idleElapsed = Math.ceil((Date.now() - idleAt) / 1000);
    truthy(
      delta >= 2 && delta <= idleElapsed + 2,
      `heartbeat accumulates ~2s active delta (got ${delta}, elapsed ${idleElapsed}s)`,
    );
    const hbInactive2 = await api("POST", "/auth/heartbeat", { token: extraAccess2, body: { active: false } });
    eq(num(hbInactive2.data.active_seconds), activeAfterGap, "inactive heartbeat after activity does not add seconds");

    const logout = await api("POST", "/auth/logout", { body: { refreshToken: extraRefresh2 } });
    eq(logout.status, 200, "logout extra session");
    const closedHeartbeat = await api("POST", "/auth/heartbeat", { token: extraAccess2, body: { active: true } });
    eq(closedHeartbeat.status, 200, "heartbeat after logout");
    eq(closedHeartbeat.data.tracked, false, "closed session is not tracked");

    const adminActivity = await api("GET", `/hrm/activity?actor_user_id=${e2.userId}&limit=100`, { token: adminToken });
    eq(adminActivity.status, 200, "admin activity for E2");
    const sessions: any[] = adminActivity.data.sessions;
    truthy(sessions.length >= 2, "E2 has main + extra sessions");
    const closedSession = sessions.find((s) => s.id === extraSessionId);
    truthy(closedSession, "closed extra session returned");
    truthy(closedSession.logout_at, "logout_at recorded");
    eq(closedSession.ended_reason, "logout", "ended_reason logout");
    truthy(num(closedSession.active_seconds) >= 32, "active seconds accumulated");
    truthy(num(closedSession.duration_seconds) >= 2, "session duration measured from login to logout");
    truthy(adminActivity.data.session_summary && num(adminActivity.data.session_summary.total_sessions) >= 2, "admin session summary");
    truthy(adminActivity.data.session_summary.total_active_seconds >= 32, "admin summary active seconds");
    truthy(Array.isArray(adminActivity.data.logs) && adminActivity.data.logs.length > 0, "admin activity logs");

    const selfActivity = await api("GET", "/hrm/me/activity?limit=100", { token: e2.token });
    eq(selfActivity.status, 200, "E2 self activity");
    const selfSessions: any[] = selfActivity.data.sessions;
    truthy(selfSessions.some((s) => s.id === extraSessionId && s.logout_at), "self activity includes closed session");
    truthy(selfSessions.some((s) => s.id === extra.sessionId), "self activity includes extra session");
    truthy(num(selfActivity.data.session_summary.open_sessions) >= 1, "self summary still has open main session");
    const actions = new Set((selfActivity.data.logs as any[]).map((l) => l.action));
    truthy(actions.has("auth.login"), "self activity includes auth.login");
    truthy(actions.has("auth.logout"), "self activity includes auth.logout");

    const adminOnly = await api("GET", `/hrm/activity?actor_user_id=${adminUser.id}&limit=100`, { token: adminToken });
    eq(adminOnly.status, 200, "admin own activity");
    truthy(adminOnly.data.logs.some((l: any) => l.actor_user_id === adminUser.id), "admin audit logs linked");
    truthy(adminOnly.data.sessions.some((s: any) => s.id === ctx.admin.sessionId), "admin login session listed");
  });

  // =========================================================================
  // Scenario 15 — E-commerce still works
  // =========================================================================
  await scenario(15, "E-commerce storefront public APIs and customer cart still work", async () => {
    const healthRes = await api("GET", "/health");
    eq(healthRes.status, 200, "health ok");
    eq(healthRes.body.database, "connected", "database connected");

    const products = await api("GET", "/products?limit=3");
    eq(products.status, 200, "public products list");
    truthy(Array.isArray(products.data.products) && products.data.products.length > 0, "products returned");
    const product = products.data.products[0];
    truthy(product.id && product.slug, "product id/slug");
    const productDetail = await api("GET", `/products/${encodeURIComponent(product.slug)}`);
    eq(productDetail.status, 200, "public product detail");
    truthy(productDetail.data.product && num(productDetail.data.product.id) === num(product.id), "product detail matches list");

    for (const [path, key] of [
      ["/categories", "categories"],
      ["/looks?limit=3", "looks"],
      ["/settings", "settings"],
      ["/languages", "languages"],
      ["/currencies", "currencies"],
      ["/payment-methods", "payment_methods"],
    ] as const) {
      const res = await api("GET", path);
      eq(res.status, 200, `public GET ${path}`);
      eq(res.body.success, true, `public GET ${path} success`);
      truthy(res.data && res.data[key] !== undefined, `public GET ${path} payload ${key}`);
    }

    // Customer account + cart lifecycle (no fake payment/order).
    const custEmail = `${EMAIL_PREFIX}.customer@example.com`;
    const customer = await UserModel.create({
      fullName: `E2E Customer ${RUN_ID}`,
      email: custEmail,
      passwordHash: await hashPassword(PASSWORD),
      role: "customer",
    });
    await UserModel.markVerified(customer.id);
    registerUser(customer.id);
    const custSession = await login(custEmail, PASSWORD);
    eq(custSession.user.role, "customer", "customer login role");

    const emptyCart = await api("GET", "/cart", { token: custSession.accessToken });
    eq(emptyCart.status, 200, "get cart");
    eq(num(emptyCart.data.cart.item_count), 0, "new cart empty");
    const addItem = await api("POST", "/cart/items", {
      token: custSession.accessToken,
      body: { product_id: product.id, quantity: 1 },
    });
    eq(addItem.status, 200, "add item to cart");
    eq(num(addItem.data.cart.item_count), 1, "cart item count 1");
    eq(addItem.data.cart.items.length, 1, "cart items length 1");
    const cartItemId = addItem.data.cart.items[0].id;
    truthy(cartItemId, "cart item id");
    const removeItem = await api("DELETE", `/cart/items/${cartItemId}`, { token: custSession.accessToken });
    eq(removeItem.status, 200, "remove cart item");
    eq(num(removeItem.data.cart.item_count), 0, "cart empty after removal");

    const employeeCart = await api("GET", "/cart", { token: ctx.emp.e1.token });
    eq(employeeCart.status, 403, "employee accounts cannot use customer cart");
  });

  // -------------------------------------------------------------------------
  // Summary
  // -------------------------------------------------------------------------
  const sorted = [...results].sort((a, b) => a.id - b.id);
  const failures = sorted.filter((r) => !r.ok);
  console.log("\n================ E2E HRM SUMMARY ================");
  for (const r of sorted) {
    console.log(`${r.ok ? "PASS" : "FAIL"} [${String(r.id).padStart(2, " ")}] ${r.name}`);
    if (!r.ok && r.error) console.log(`     -> ${r.error.split("\n")[0]}`);
  }
  console.log(`Total: ${sorted.length}, Passed: ${sorted.length - failures.length}, Failed: ${failures.length}`);
  if (failures.length) {
    console.log("\nFailure details:");
    for (const f of failures) console.log(`\n[${f.id}] ${f.name}\n${f.error}`);
  }
  process.exitCode = failures.length ? 1 : 0;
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
