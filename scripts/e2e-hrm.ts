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
import { HrmWorkforceService } from "../src/services/hrm/workforce.service";
import { HrmEmployeeModel } from "../src/models/hrm/employee.model";

const API = process.env.E2E_API_BASE ?? "http://localhost:5000/api/v1";
const RUN_ID = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`;
const EMAIL_PREFIX = `e2e.${RUN_ID}`;
const PASSWORD = "E2ePass123";
const REQUEST_TIMEOUT_MS = 180_000;

type ApiResult = { status: number; body: any; data: any };

const accessAlias = new Map<string, string>();
const refreshByAccess = new Map<string, string>();

function rememberSession(data: { accessToken?: string; refreshToken?: string } | null | undefined) {
  if (data?.accessToken && data?.refreshToken) {
    refreshByAccess.set(data.accessToken, data.refreshToken);
    if (!accessAlias.has(data.accessToken)) accessAlias.set(data.accessToken, data.accessToken);
  }
}

function resolveAccessToken(token: string): string {
  let current = token;
  let guard = 0;
  while (guard < 20) {
    const next = accessAlias.get(current);
    if (!next || next === current) break;
    current = next;
    guard += 1;
  }
  return current;
}

async function sendRequest(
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

async function refreshExpiredAccessToken(oldAccess: string): Promise<string | null> {
  const currentAccess = resolveAccessToken(oldAccess);
  const refreshToken = refreshByAccess.get(currentAccess);
  if (!refreshToken) return null;
  const res = await sendRequest("POST", "/auth/refresh", { body: { refreshToken } });
  if (res.status !== 200 || !res.data?.accessToken || !res.data?.refreshToken) return null;
  const newAccess = String(res.data.accessToken);
  const newRefresh = String(res.data.refreshToken);
  rememberSession({ accessToken: newAccess, refreshToken: newRefresh });
  accessAlias.set(currentAccess, newAccess);
  accessAlias.set(oldAccess, newAccess);
  refreshByAccess.delete(currentAccess);
  return newAccess;
}

async function api(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<ApiResult> {
  const initialToken = opts.token ? resolveAccessToken(opts.token) : undefined;
  let res = await sendRequest(method, path, { ...opts, token: initialToken });
  const canRefresh =
    res.status === 401 &&
    Boolean(opts.token) &&
    !path.startsWith("/auth/login") &&
    !path.startsWith("/auth/refresh") &&
    !path.startsWith("/auth/logout");
  if (canRefresh) {
    const refreshed = await refreshExpiredAccessToken(opts.token!);
    if (refreshed) {
      res = await sendRequest(method, path, { ...opts, token: refreshed });
    }
  }
  return res;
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
  dailyRunDates: [] as string[],
  attendanceRestores: [] as Array<{ id: string; scheduleId: string | null }>,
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
  if (res.status === 403 && res.data?.requiresVerification) {
    // Admin-created employee accounts start unverified: complete the first
    // login through the email OTP verification flow with a known test OTP.
    const knownOtp = "123456";
    const otpHash = crypto.createHash("sha256").update(knownOtp).digest("hex");
    await query(
      `UPDATE email_otps SET otp_hash = $2, attempts = 0
       WHERE user_id = (SELECT id FROM users WHERE LOWER(email) = LOWER($1))
         AND purpose = 'register' AND consumed_at IS NULL`,
      [email, otpHash],
    );
    const verified = await api("POST", "/auth/verify-otp", {
      body: { email, otp: knownOtp, purpose: "register" },
    });
    eq(verified.status, 200, `verify otp login ${email}`);
    truthy(
      verified.data?.accessToken && verified.data?.refreshToken && verified.data?.sessionId,
      "login tokens",
    );
    rememberSession(verified.data);
    return verified.data;
  }
  eq(res.status, 200, `login ${email}`);
  truthy(res.data?.accessToken && res.data?.refreshToken && res.data?.sessionId, "login tokens");
  rememberSession(res.data);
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

/** Insert a legacy snapshot-less roster row directly (pre-generation era). */
async function seedLegacySchedule(
  employeeId: string,
  shiftId: string,
  workDate: string,
  startTime: string,
  endTime: string,
): Promise<string> {
  const { rows } = await query<{ id: string }>(
    `INSERT INTO employee_schedules
       (employee_id, shift_id, work_date, scheduled_start, scheduled_end, status)
     VALUES ($1, $2, $3::date, $4, $5, 'assigned')
     RETURNING id`,
    [
      employeeId,
      shiftId,
      workDate,
      `${workDate}T${startTime}:00+06:00`,
      `${workDate}T${endTime}:00+06:00`,
    ],
  );
  return rows[0].id;
}

async function deleteSchedulesById(ids: string[]) {
  if (!ids.length) return;
  await query("DELETE FROM employee_schedules WHERE id = ANY($1::uuid[])", [ids]);
}

async function fetchScheduleRowsForEmployeeDate(employeeId: string, workDate: string) {
  const { rows } = await query<any>(
    `SELECT * FROM employee_schedules
     WHERE employee_id = $1 AND work_date = $2::date
     ORDER BY created_at ASC`,
    [employeeId, workDate],
  );
  return rows;
}

async function setEmployeeWorkConfig(
  adminToken: string,
  employeeId: string,
  body: Record<string, unknown>,
  label: string,
) {
  const res = await api("PATCH", `/hrm/employees/${employeeId}`, {
    token: adminToken,
    body: { schedule_custom_enabled: false, ...body },
  });
  eq(res.status, 200, label);
  return res.data;
}

async function applyAndApproveLeave(
  adminToken: string,
  employeeToken: string,
  leaveTypeId: string,
  workDate: string,
  reason: string,
): Promise<string> {
  const apply = await api("POST", "/hrm/me/leave-requests", {
    token: employeeToken,
    body: {
      leave_type_id: leaveTypeId,
      start_date: workDate,
      end_date: workDate,
      reason,
    },
  });
  eq(apply.status, 201, `apply leave ${workDate}`);
  const id = apply.data.request.id as string;
  const approve = await api("PATCH", `/hrm/leave-requests/${id}/approve`, {
    token: adminToken,
    body: { decision_note: reason },
  });
  eq(approve.status, 200, `approve leave ${workDate}`);
  return id;
}

async function countSchedulesOnDates(employeeIds: string[], dates: string[]) {
  if (!employeeIds.length || !dates.length) return 0;
  const { rows } = await query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM employee_schedules
     WHERE employee_id = ANY($1::uuid[]) AND work_date = ANY($2::date[])`,
    [employeeIds, dates],
  );
  return rows[0].count;
}

async function insertDailyRun(
  workDate: string,
  status: "processing" | "completed" | "failed",
  attempts = 1,
  lastError: string | null = null,
) {
  await query(
    `INSERT INTO hrm_daily_schedule_runs
       (work_date, status, attempts, last_error, started_at, completed_at, updated_at)
     VALUES ($1::date, $2::varchar(16), $3, $4, NOW(),
             CASE WHEN $5::boolean THEN NOW() ELSE NULL END, NOW())
     ON CONFLICT (work_date) DO UPDATE SET
       status = EXCLUDED.status,
       attempts = EXCLUDED.attempts,
       last_error = EXCLUDED.last_error,
       started_at = NOW(),
       completed_at = EXCLUDED.completed_at,
       updated_at = NOW()`,
    [workDate, status, attempts, lastError, status === "completed"],
  );
}

async function seedCompletedDailyRun(workDate: string) {
  await insertDailyRun(workDate, "completed", 1, null);
  if (!ctx.dailyRunDates.includes(workDate)) ctx.dailyRunDates.push(workDate);
}

function registerRunDate(workDate: string) {
  if (!ctx.dailyRunDates.includes(workDate)) ctx.dailyRunDates.push(workDate);
}

function expectError(res: ApiResult, status: number, text: string | undefined, label: string) {
  eq(res.status, status, label);
  if (text) {
    const message = String(res.body?.message ?? "");
    truthy(
      message.includes(text),
      `${label}: expected error message to include ${JSON.stringify(text)}, got ${JSON.stringify(message)}`,
    );
  }
}

async function employeeRecord(employeeId: string) {
  const record = await HrmEmployeeModel.findById(employeeId);
  if (!record) throw new Error(`Employee record not found: ${employeeId}`);
  return record;
}

function empActor(emp: { userId: string; email: string; employeeId: string }) {
  return { userId: emp.userId, email: emp.email, employeeId: emp.employeeId };
}

async function fetchAttendanceForEmployeeDate(employeeId: string, workDate: string) {
  const { rows } = await query<any>(
    `SELECT * FROM attendance_records
     WHERE employee_id = $1 AND work_date = $2::date
     LIMIT 1`,
    [employeeId, workDate],
  );
  return rows[0] ?? null;
}

async function fetchDailyRun(workDate: string) {
  const { rows } = await query<any>(
    "SELECT * FROM hrm_daily_schedule_runs WHERE work_date = $1::date LIMIT 1",
    [workDate],
  );
  return rows[0] ?? null;
}

async function ensureCompletedRun(workDate: string) {
  const existing = await fetchDailyRun(workDate);
  if (!existing || existing.status !== "completed") {
    await insertDailyRun(workDate, "completed", existing?.attempts ?? 1, null);
  }
  if (!ctx.dailyRunDates.includes(workDate)) ctx.dailyRunDates.push(workDate);
}

async function fetchScheduleRow(id: string) {
  const { rows } = await query<any>("SELECT * FROM employee_schedules WHERE id = $1", [id]);
  return rows[0] ?? null;
}

function assertAttendanceCoreUnchanged(before: any, after: any, label: string) {
  truthy(before && after, `${label}: attendance exists`);
  eq(after.id, before.id, `${label}: same attendance id`);
  eq(tsMs(after.clock_in_at), tsMs(before.clock_in_at), `${label}: clock-in preserved`);
  eq(
    after.clock_out_at === null ? null : tsMs(after.clock_out_at),
    before.clock_out_at === null ? null : tsMs(before.clock_out_at),
    `${label}: clock-out preserved`,
  );
  eq(after.status, before.status, `${label}: attendance status preserved`);
  eq(after.note ?? null, before.note ?? null, `${label}: attendance note preserved`);
}

/** Instant corresponding to a Dhaka (UTC+6) local wall-clock date/time. */
function dhakaTime(date: string, hhmm: string): Date {
  const [h, m] = hhmm.split(":").map(Number);
  const utcMidnight = Date.parse(`${date}T00:00:00.000Z`);
  return new Date(utcMidnight + (h * 60 + m - 6 * 60) * 60 * 1000);
}

async function seedLegacyScheduleWithStatus(
  employeeId: string,
  shiftId: string,
  workDate: string,
  startTime: string,
  endTime: string,
  status: string,
): Promise<string> {
  const { rows } = await query<{ id: string }>(
    `INSERT INTO employee_schedules
       (employee_id, shift_id, work_date, scheduled_start, scheduled_end, status)
     VALUES ($1, $2, $3::date, $4, $5, $6)
     RETURNING id`,
    [
      employeeId,
      shiftId,
      workDate,
      `${workDate}T${startTime}:00+06:00`,
      `${workDate}T${endTime}:00+06:00`,
      status,
    ],
  );
  return rows[0].id;
}

const tsMs = (value: unknown): number => new Date(String(value)).getTime();

function schedulesOverlap(
  a: { scheduled_start: string; scheduled_end: string },
  b: { scheduled_start: string; scheduled_end: string },
): boolean {
  return tsMs(a.scheduled_start) < tsMs(b.scheduled_end) && tsMs(b.scheduled_start) < tsMs(a.scheduled_end);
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
           AND type IN (
             'hrm_leave_requested','hrm_leave_cancelled',
             'hrm_shift_exchange_requested','hrm_shift_exchange_sent',
             'hrm_shift_exchange_pending_approval','hrm_shift_exchange_approved',
             'hrm_shift_exchange_rejected','hrm_shift_exchange_cancelled',
             'hrm_shift_exchange_accepted_by_target'
           )`,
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

    if (ctx.dailyRunDates.length) {
      const runDates: string[] = Array.from(new Set(ctx.dailyRunDates as string[]));
      await q(
        "delete synthetic non-test schedules",
        `DELETE FROM employee_schedules
         WHERE work_date = ANY($1::date[])
           AND shift_exchange_request_id IS NULL
           AND created_by IS NULL
           AND employee_id NOT IN (
             SELECT id FROM employees WHERE user_id = ANY($2::uuid[])
           )`,
        [runDates, userIds.length ? userIds : ["00000000-0000-0000-0000-000000000000"]],
      );
      for (const restore of ctx.attendanceRestores as Array<{ id: string; scheduleId: string | null }>) {
        await q(
          "restore synthetic attendance link",
          "UPDATE attendance_records SET schedule_id = $2 WHERE id = $1",
          [restore.id, restore.scheduleId],
        );
      }
      await q(
        "delete daily schedule runs",
        "DELETE FROM hrm_daily_schedule_runs WHERE work_date = ANY($1::date[])",
        [runDates],
      );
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

  await scenario(1, "Admin creates employees (with auto-created unverified accounts, salary revisions & work configuration)", async () => {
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
        schedule_custom_enabled: true,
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

    // Recurring pattern is configuration only: no future schedule rows are
    // materialised on creation, and the recorded-only admin list stays empty.
    const rangeEnd = addDays(today, 13);
    const e4SchedulesRes = await api(
      "GET",
      `/hrm/schedules?employee_id=${r4.data.employee.id}&from=${today}&to=${rangeEnd}&limit=100`,
      { token: adminToken },
    );
    eq(e4SchedulesRes.status, 200, "list E4 recorded schedules");
    eq(e4SchedulesRes.data.schedules.length, 0, "E4 has no pre-generated future schedule rows");
    const e4RowsNow = await query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM employee_schedules WHERE employee_id = $1",
      [r4.data.employee.id],
    );
    eq(e4RowsNow.rows[0].count, 0, "no schedule rows materialised for configured E4");
    const createSchedForbidden = await api("POST", "/hrm/schedules", {
      token: adminToken,
      body: { employee_id: r4.data.employee.id, shift_id: dayShiftId, work_date: today },
    });
    eq(createSchedForbidden.status, 403, "admin schedule creation endpoint disabled");
    const bulkSchedForbidden = await api("POST", "/hrm/schedules/bulk", {
      token: adminToken,
      body: { employee_ids: [r4.data.employee.id], shift_id: dayShiftId, work_dates: [today] },
    });
    eq(bulkSchedForbidden.status, 403, "admin bulk schedule generation endpoint disabled");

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

    // No manual schedule creation: the flexible shift comes from E1's dynamic
    // recurring work configuration (assigned shift + working day = today).
    const cfg = await api("PATCH", `/hrm/employees/${e1.employeeId}`, {
      token: adminToken,
      body: { assigned_shift_id: flexShiftId, working_days: [weekdayOfDate(today)] },
    });
    eq(cfg.status, 200, "configure E1 dynamic flex shift for today");
    eq(cfg.data.work_config.effective_shift.shiftId, flexShiftId, "E1 assigned flex shift");
    eq(cfg.data.work_config.effective_shift.source, "assigned_shift", "E1 no custom override");
    eq(
      cfg.data.work_config.effective_shift.startTime.slice(0, 5),
      fmtMin(flexStartMin),
      "E1 effective start time from shift template",
    );

    const noScheduleClockIn = await api("POST", "/hrm/me/attendance/clock-in", { token: e2.token, body: {} });
    eq(noScheduleClockIn.status, 400, "clock-in without an active schedule rejected");

    const clockIn = await api("POST", "/hrm/me/attendance/clock-in", { token: e1.token, body: { note: "E2E clock in" } });
    eq(clockIn.status, 201, "E1 self clock-in");
    const record = clockIn.data.record;
    truthy(record.clock_in_at, "clock_in_at set");
    eq(record.clock_out_at, null, "clock_out_at null after clock-in");
    eq(record.source, "self", "attendance source self");
    eq(record.schedule_id, null, "clock-in does not create or attach a schedule row");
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

    // Attendance (clock-in/out) must never materialise a schedule record.
    const e1SchedRows = await query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM employee_schedules WHERE employee_id = $1 AND work_date = $2::date",
      [e1.employeeId, today],
    );
    eq(e1SchedRows.rows[0].count, 0, "clock-in/clock-out created no schedule row");
    const e1AttRow = await query<{ schedule_id: string | null }>(
      "SELECT schedule_id FROM attendance_records WHERE id = $1",
      [record.id],
    );
    eq(e1AttRow.rows[0].schedule_id, null, "attendance schedule_id stays null without an explicit schedule");

    // Restore E1's original unconfigured state for later scenarios/payroll.
    const restore = await api("PATCH", `/hrm/employees/${e1.employeeId}`, {
      token: adminToken,
      body: { assigned_shift_id: null, working_days: null, schedule_custom_enabled: false },
    });
    eq(restore.status, 200, "restore E1 default work configuration");
    eq(restore.data.work_config.effective_shift.source, "none", "E1 work config restored");
    eq(restore.data.work_config.working_days, null, "E1 working days restored");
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

    // Self schedule view exposes personal work config but only recorded rows:
    // the recurring pattern is resolved dynamically and never pre-generated.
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
    eq(selfSched.data.schedules.length, 0, "self schedule list contains no pre-generated future rows");
    const e4RowsBefore = await query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM employee_schedules WHERE employee_id = $1",
      [e4.employeeId],
    );
    eq(e4RowsBefore.rows[0].count, 0, "opening self schedule generates no schedule rows");

    // The legacy ensure endpoint no longer exists (no bulk generation).
    const ensureRes = await api("POST", "/hrm/me/schedules/ensure", { token: e4.token, body: {} });
    eq(ensureRes.status, 404, "legacy schedule ensure endpoint removed");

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
    eq(e4Rec.schedule_id, null, "E4 dynamic-pattern clock-in creates no schedule row");
    e4AttendanceId = e4Rec.id;
    const e4SchedAfterIn = await query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM employee_schedules WHERE employee_id = $1",
      [e4.employeeId],
    );
    eq(e4SchedAfterIn.rows[0].count, 0, "no schedule row materialised by E4 clock-in");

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

    // Changing recurring config must not materialise or mutate schedule rows;
    // the dynamic calendar updates immediately instead.
    const e4SchedulesAfter = await api(
      "GET",
      `/hrm/schedules?employee_id=${e4.employeeId}&from=${today}&to=${e4RangeEnd}&limit=100`,
      { token: adminToken },
    );
    eq(e4SchedulesAfter.status, 200, "list E4 recorded schedules after work config update");
    eq(e4SchedulesAfter.data.schedules.length, 0, "work config update generates no schedule rows");
    const e4RowsAfter = await query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM employee_schedules WHERE employee_id = $1",
      [e4.employeeId],
    );
    eq(e4RowsAfter.rows[0].count, 0, "no schedule rows exist for E4 after config update");
    const e4AttAfter = await api("GET", `/hrm/me/attendance?from=${today}&to=${today}`, { token: e4.token });
    eq(e4AttAfter.data.records.length, 1, "E4 attendance preserved after schedule config update");
    eq(e4AttAfter.data.records[0].clock_in_at, e4Rec.clock_in_at, "E4 attendance clock-in preserved");
    eq(e4AttAfter.data.records[0].clock_out_at, e4Out.clock_out_at, "E4 attendance clock-out preserved");
    const e4Calendar = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${today}&to=${addDays(today, 20)}`,
      { token: e4.token },
    );
    eq(e4Calendar.status, 200, "E4 exchange calendar resolves dynamic pattern");
    const calToday = e4Calendar.data.days.find((d: any) => d.date === today);
    eq(calToday.reason, "today", "calendar disables today");
    const e4HolRes = await api(
      "GET",
      `/hrm/me/holidays?from=${today}&to=${addDays(today, 20)}`,
      { token: e4.token },
    );
    eq(e4HolRes.status, 200, "E4 self holidays for calendar expectations");
    const holidaySet = new Set<string>(
      (e4HolRes.data.holidays as any[]).map((h) => String(h.holiday_date).slice(0, 10)),
    );
    const specialSet = new Set<string>(
      (e4HolRes.data.special_working_days as any[]).map((d) => String(d.work_date).slice(0, 10)),
    );
    const calFutureWork = e4Calendar.data.days.filter(
      (d: any) =>
        d.date > today &&
        !holidaySet.has(d.date) &&
        (e4FinalWorkingDays.includes(weekdayOfDate(d.date)) || specialSet.has(d.date)),
    );
    truthy(calFutureWork.length > 0, "E4 has future working days dynamically resolved");
    truthy(
      calFutureWork.every(
        (d: any) => d.selectable === true && d.schedule && d.schedule.source === "weekly_pattern" && d.schedule.schedule_id === null,
      ),
      "dynamic calendar returns expected shift without creating rows",
    );
    const e4CalendarOff = e4Calendar.data.days.filter(
      (d: any) =>
        d.date > today &&
        !holidaySet.has(d.date) &&
        !specialSet.has(d.date) &&
        !e4FinalWorkingDays.includes(weekdayOfDate(d.date)),
    );
    truthy(e4CalendarOff.length > 0, "E4 has weekly off days in range");
    truthy(
      e4CalendarOff.every((d: any) => d.selectable === false && d.reason === "weekly_off"),
      "calendar disables weekly off days",
    );
    const calHoliday = e4Calendar.data.days.find((d: any) => holidaySet.has(d.date) && d.date > today);
    if (calHoliday) {
      eq(calHoliday.selectable, false, "holiday disabled on exchange calendar");
      eq(calHoliday.reason, "holiday", "holiday calendar reason");
    }
    const e4RowsAfterCalendar = await query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM employee_schedules WHERE employee_id = $1",
      [e4.employeeId],
    );
    eq(e4RowsAfterCalendar.rows[0].count, 0, "opening exchange calendar creates no schedule rows");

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
    eq(e4Dash.data.today_schedule ?? null, null, "E4 dashboard has no today schedule on off day");
    const e4DashSchedules = e4Dash.data.upcoming_schedules as any[];
    truthy(e4DashSchedules.length > 0, "E4 dashboard shows derived upcoming working days");
    truthy(
      e4DashSchedules.every(
        (s) =>
          s.is_derived === true &&
          String(s.id).startsWith("derived-") &&
          s.source === "weekly_pattern" &&
          s.work_date !== today &&
          e4FinalWorkingDays.includes(weekdayOfDate(String(s.work_date).slice(0, 10))),
      ),
      "E4 dashboard upcoming schedules are derived (not persisted rows) matching updated working days",
    );
    const e4RowsDash = await query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM employee_schedules WHERE employee_id = $1",
      [e4.employeeId],
    );
    eq(e4RowsDash.rows[0].count, 0, "dashboard never materialises schedule rows");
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
    // Ensure the latest policy for March 2026 has the weekend pattern this
    // scenario asserts on, regardless of live admin-created policies.
    const earlyPolicy = await api("POST", "/hrm/payroll/policies", {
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
        notes: `E2E early policy ${RUN_ID}`,
      },
    });
    eq(earlyPolicy.status, 201, "create deterministic payroll policy for leave sync");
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
    // Historical February 2026 assignments are seeded as legacy snapshot-less
    // roster rows (the bulk schedule API is permanently disabled now). They stay
    // valid explicit rows for payroll/attendance resolution.
    const seedLegacyRows = async (employeeId: string, workDates: string[]) => {
      for (const date of workDates) {
        await query(
          `INSERT INTO employee_schedules
             (employee_id, shift_id, work_date, scheduled_start, scheduled_end, status)
           VALUES ($1, $2, $3::date, $4, $5, 'assigned')
           ON CONFLICT DO NOTHING`,
          [
            employeeId,
            dayShiftId,
            date,
            `${date}T09:00:00+06:00`,
            `${date}T17:00:00+06:00`,
          ],
        );
      }
      const { rows } = await query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM employee_schedules
         WHERE employee_id = $1 AND work_date = ANY($2::date[]) AND shift_exchange_request_id IS NULL`,
        [employeeId, workDates],
      );
      eq(rows[0].count, workDates.length, `legacy Feb rows seeded (${workDates.length})`);
    };
    await seedLegacyRows(ctx.emp.e1.employeeId, e1FebScheduled);
    await seedLegacyRows(ctx.emp.e2.employeeId, e2FebScheduled);
    await seedLegacyRows(ctx.emp.e3.employeeId, e3FebScheduled);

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
        designation: "Software Engineer",
        department: "Engineering",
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
  // Scenarios 8, 9, 10 — Same-date shift exchange flow, confirmed assignments
  // and payroll safety
  // =========================================================================
  let approvedExchangeId = "";
  let approvedE1ScheduleId = "";
  let approvedE2ScheduleId = "";
  let e1D1LegacyId = "";
  let e2D1LegacyId = "";
  let nextRunId = "";

  const fullTimeLabel = "Full-time";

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

    // Same-date exchange setup: E1 day shift (09:00-17:00) and E2 evening
    // shift (13:00-21:00) on D1 overlap between 13:00 and 17:00.
    e1D1LegacyId = await seedLegacySchedule(e1.employeeId, dayShiftId, D1, "09:00", "17:00");
    e2D1LegacyId = await seedLegacySchedule(e2.employeeId, eveningShiftId, D1, "13:00", "21:00");

    // Availability is dynamic: no rows are generated by listing or selection.
    const colleagues = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues?work_date=${D1}`,
      { token: e1.token },
    );
    eq(colleagues.status, 200, "E1 lists available colleagues for D1");
    eq(
      String(colleagues.data.requester_schedule.shift_id),
      dayShiftId,
      "requester schedule is E1 day shift",
    );
    eq(colleagues.data.requester_schedule.employment_type_label, fullTimeLabel, "requester shift type label");
    eq(
      new Date(colleagues.data.requester_schedule.scheduled_start).getTime(),
      new Date(`${D1}T09:00:00+06:00`).getTime(),
      "requester shift start snapshot",
    );
    eq(
      new Date(colleagues.data.requester_schedule.scheduled_end).getTime(),
      new Date(`${D1}T17:00:00+06:00`).getTime(),
      "requester shift end snapshot",
    );
    const e2Candidate = (colleagues.data.colleagues as any[]).find(
      (c) => c.employee_id === e2.employeeId,
    );
    truthy(e2Candidate, "E2 listed as available overlapping colleague");
    eq(e2Candidate.schedule.shift_id, eveningShiftId, "E2 candidate shift is evening shift");
    eq(e2Candidate.schedule.employment_type_label, fullTimeLabel, "E2 candidate shift type label");
    eq(
      new Date(e2Candidate.schedule.scheduled_start).getTime(),
      new Date(`${D1}T13:00:00+06:00`).getTime(),
      "E2 candidate shift start snapshot",
    );
    eq(
      new Date(e2Candidate.schedule.scheduled_end).getTime(),
      new Date(`${D1}T21:00:00+06:00`).getTime(),
      "E2 candidate shift end snapshot",
    );
    truthy(
      !(colleagues.data.colleagues as any[]).some((c) => c.employee_id === e3.employeeId),
      "E3 without a schedule on D1 is not listed",
    );

    const colleagueDetail = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues/${e2.employeeId}?work_date=${D1}`,
      { token: e1.token },
    );
    eq(colleagueDetail.status, 200, "E1 selects E2 and auto-loads shift detail");
    eq(colleagueDetail.data.employee.id, e2.employeeId, "colleague detail employee id");
    eq(colleagueDetail.data.employee.full_name, `E2E Employee Two ${RUN_ID}`, "colleague detail name");
    eq(colleagueDetail.data.schedule.shift_id, eveningShiftId, "colleague detail shift id");
    eq(
      String(colleagueDetail.data.schedule.shift_name),
      `E2E Evening ${RUN_ID}`,
      "colleague detail shift name",
    );
    eq(
      new Date(colleagueDetail.data.schedule.scheduled_start).getTime(),
      new Date(`${D1}T13:00:00+06:00`).getTime(),
      "colleague detail start matches date-specific shift",
    );
    eq(
      new Date(colleagueDetail.data.schedule.scheduled_end).getTime(),
      new Date(`${D1}T21:00:00+06:00`).getTime(),
      "colleague detail end matches date-specific shift",
    );
    eq(num(colleagueDetail.data.schedule.break_minutes), 0, "colleague detail break snapshot");
    eq(colleagueDetail.data.schedule.source, "explicit", "colleague detail explicit schedule source");

    // Opening the form, selecting a date, listing colleagues and loading a
    // colleague detail must never materialise schedule rows.
    const rowsAfterSelect = await query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM employee_schedules
       WHERE work_date = $1::date AND employee_id = ANY($2::uuid[])`,
      [D1, [e1.employeeId, e2.employeeId, e3.employeeId]],
    );
    eq(rowsAfterSelect.rows[0].count, 2, "only the two seeded legacy rows exist on D1");

    // Self serve wrong combinations of date / target are validated server-side.
    const todayAttempt = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: today, target_employee_id: e2.employeeId },
    });
    eq(todayAttempt.status, 400, "exchange for today rejected");
    const pastAttempt = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: addDays(today, -1), target_employee_id: e2.employeeId },
    });
    eq(pastAttempt.status, 400, "exchange for past date rejected");
    const selfAttempt = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: D1, target_employee_id: e1.employeeId },
    });
    eq(selfAttempt.status, 400, "exchange with self rejected");

    const req = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: {
        work_date: D1,
        target_employee_id: e2.employeeId,
        requester_note: "E2E swap request",
      },
    });
    eq(req.status, 201, "E1 creates same-date shift exchange request");
    eq(req.data.request.status, "pending_target", "exchange pending_target");
    approvedExchangeId = req.data.request.id;
    const reqRow = req.data.request;
    eq(String(reqRow.work_date).slice(0, 10), D1, "request snapshots work_date");
    eq(reqRow.requester_shift_name, `E2E Day ${RUN_ID}`, "request snapshots requester shift name");
    eq(reqRow.target_shift_name, `E2E Evening ${RUN_ID}`, "request snapshots target shift name");
    eq(reqRow.requester_employment_type, "full_time", "request snapshots requester employment type");
    eq(reqRow.target_employment_type, "full_time", "request snapshots target employment type");
    eq(
      new Date(reqRow.requester_scheduled_start).getTime(),
      new Date(`${D1}T09:00:00+06:00`).getTime(),
      "request snapshots requester start",
    );
    eq(
      new Date(reqRow.requester_scheduled_end).getTime(),
      new Date(`${D1}T17:00:00+06:00`).getTime(),
      "request snapshots requester end",
    );
    eq(
      new Date(reqRow.target_scheduled_start).getTime(),
      new Date(`${D1}T13:00:00+06:00`).getTime(),
      "request snapshots target start",
    );
    eq(
      new Date(reqRow.target_scheduled_end).getTime(),
      new Date(`${D1}T21:00:00+06:00`).getTime(),
      "request snapshots target end",
    );
    eq(num(reqRow.requester_break_minutes), 0, "request snapshots requester break");
    eq(num(reqRow.target_break_minutes), 0, "request snapshots target break");
    eq(reqRow.requester_crosses_midnight, false, "request snapshots requester crosses flag");
    eq(reqRow.target_crosses_midnight, false, "request snapshots target crosses flag");

    // Creating a request creates no schedule rows yet.
    const rowsAfterRequest = await query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM employee_schedules
       WHERE work_date = $1::date AND shift_exchange_request_id IS NOT NULL`,
      [D1],
    );
    eq(rowsAfterRequest.rows[0].count, 0, "pending exchange creates no schedule rows");

    const conflict = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: D1, target_employee_id: e2.employeeId },
    });
    eq(conflict.status, 409, "duplicate open exchange involving same employees/date rejected");

    // Calendar marks the date as busy while the request is pending.
    const monthCal = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?month=${D1.slice(0, 7)}`,
      { token: e1.token },
    );
    eq(monthCal.status, 200, "calendar month query");
    const calD1 = (monthCal.data.days as any[]).find((d) => d.date === D1);
    truthy(calD1, "D1 present in month calendar");
    eq(calD1.selectable, false, "D1 disabled while exchange pending");
    eq(calD1.reason, "existing_exchange", "D1 reason existing_exchange");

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
    eq(String(preview.data.request.work_date).slice(0, 10), D1, "preview shows exchange date");
    eq(
      preview.data.request.requester_shift_name,
      `E2E Day ${RUN_ID}`,
      "preview shows requester snapshot shift name",
    );
    eq(
      preview.data.request.target_shift_name,
      `E2E Evening ${RUN_ID}`,
      "preview shows target snapshot shift name",
    );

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

    // Cancel flow on D2 revokes the outstanding target token and leaves no
    // schedule rows behind once the throwaway legacy rows are removed.
    const e1D2LegacyId = await seedLegacySchedule(e1.employeeId, dayShiftId, D2, "09:00", "17:00");
    const e2D2LegacyId = await seedLegacySchedule(e2.employeeId, eveningShiftId, D2, "13:00", "21:00");
    const req2 = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: {
        work_date: D2,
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
    const cancelAgain = await api("PATCH", `/hrm/me/shift-exchanges/${req2.data.request.id}/cancel`, {
      token: e1.token,
      body: { reason: "Again" },
    });
    eq(cancelAgain.status, 409, "cancelled exchange cannot be cancelled again");
    await query(
      `UPDATE shift_exchange_requests
       SET requester_schedule_id = NULL, target_schedule_id = NULL
       WHERE id = $1`,
      [req2.data.request.id],
    );
    await deleteSchedulesById([e1D2LegacyId, e2D2LegacyId]);
  });

  await scenario(9, "Approved exchange creates only the exchanged-date records for the correct employees", async () => {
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

    // Legacy rows are marked swapped (verified via DB, not the recorded list).
    const legacyRows = await query<{ id: string; status: string }>(
      "SELECT id, status FROM employee_schedules WHERE id = ANY($1::uuid[]) ORDER BY id",
      [[e1D1LegacyId, e2D1LegacyId]],
    );
    eq(legacyRows.rows.length, 2, "both legacy rows still exist historically");
    truthy(
      legacyRows.rows.every((r) => r.status === "swapped"),
      "original legacy assignments marked swapped",
    );

    // Exactly one exchange-linked row per employee on the exchanged date.
    const exRows = await query<any>(
      `SELECT * FROM employee_schedules
       WHERE shift_exchange_request_id = $1
       ORDER BY employee_id ASC`,
      [approvedExchangeId],
    );
    eq(exRows.rows.length, 2, "exactly two exchange schedule rows created");
    const e1Ex = exRows.rows.find((r) => r.employee_id === e1.employeeId);
    const e2Ex = exRows.rows.find((r) => r.employee_id === e2.employeeId);
    truthy(e1Ex && e2Ex, "one exchange row per employee");
    approvedE1ScheduleId = e1Ex.id;
    approvedE2ScheduleId = e2Ex.id;
    eq(String(e1Ex.work_date).slice(0, 10), D1, "E1 exchange row on exchanged date");
    eq(String(e2Ex.work_date).slice(0, 10), D1, "E2 exchange row on exchanged date");
    eq(e1Ex.shift_id, eveningShiftId, "E1 exchange row uses E2 evening shift");
    eq(e2Ex.shift_id, dayShiftId, "E2 exchange row uses E1 day shift");
    eq(e1Ex.status, "assigned", "E1 exchange row active assignment");
    eq(e2Ex.status, "assigned", "E2 exchange row active assignment");
    eq(
      new Date(e1Ex.scheduled_start).getTime(),
      new Date(`${D1}T13:00:00+06:00`).getTime(),
      "E1 exchange start matches E2 shift",
    );
    eq(
      new Date(e1Ex.scheduled_end).getTime(),
      new Date(`${D1}T21:00:00+06:00`).getTime(),
      "E1 exchange end matches E2 shift",
    );
    eq(
      new Date(e2Ex.scheduled_start).getTime(),
      new Date(`${D1}T09:00:00+06:00`).getTime(),
      "E2 exchange start matches E1 shift",
    );
    eq(
      new Date(e2Ex.scheduled_end).getTime(),
      new Date(`${D1}T17:00:00+06:00`).getTime(),
      "E2 exchange end matches E1 shift",
    );
    eq(num(e1Ex.break_minutes), 0, "E1 exchange snapshots target break");
    eq(num(e2Ex.break_minutes), 0, "E2 exchange snapshots requester break");
    eq(e1Ex.crosses_midnight, false, "E1 exchange snapshots target crosses flag");
    eq(e2Ex.crosses_midnight, false, "E2 exchange snapshots requester crosses flag");

    // No other rows were generated on D2 or any other date.
    const activeRowsD1 = await query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM employee_schedules
       WHERE work_date = $1::date AND status IN ('assigned','worked','attempt','absent')`,
      [D1],
    );
    eq(activeRowsD1.rows[0].count, 2, "only the two confirmed exchange rows are active on D1");

    // Recorded-only self lists: exchange row appears, swapped legacy row does not.
    const e1Schedules = await api("GET", `/hrm/me/schedules?from=${D1}&to=${D2}`, { token: e1.token });
    eq(e1Schedules.status, 200, "E1 recorded schedules D1..D2");
    eq(e1Schedules.data.schedules.length, 1, "E1 recorded list has only the exchange row");
    const e1Row = e1Schedules.data.schedules[0];
    eq(e1Row.id, approvedE1ScheduleId, "E1 recorded row id is exchange row");
    eq(String(e1Row.work_date).slice(0, 10), D1, "E1 recorded row date D1");
    eq(e1Row.shift_id, eveningShiftId, "E1 recorded row shift is evening");
    eq(e1Row.status, "assigned", "E1 recorded exchange row status assigned");
    eq(e1Row.source, "exchange", "E1 recorded row source exchange");
    eq(e1Row.is_derived, false, "E1 recorded row is persisted not derived");
    eq(e1Row.shift_exchange_request_id, approvedExchangeId, "E1 row linked to exchange transaction");
    eq(num(e1Row.break_minutes), 0, "E1 recorded row snapshot break");
    eq(e1Row.crosses_midnight, false, "E1 recorded row snapshot crosses flag");

    const e2Schedules = await api("GET", `/hrm/me/schedules?from=${D1}&to=${D2}`, { token: e2.token });
    eq(e2Schedules.status, 200, "E2 recorded schedules D1..D2");
    eq(e2Schedules.data.schedules.length, 1, "E2 recorded list has only the exchange row");
    const e2Row = e2Schedules.data.schedules[0];
    eq(e2Row.id, approvedE2ScheduleId, "E2 recorded row id is exchange row");
    eq(String(e2Row.work_date).slice(0, 10), D1, "E2 recorded row date D1");
    eq(e2Row.shift_id, dayShiftId, "E2 recorded row shift is day shift");
    eq(e2Row.status, "assigned", "E2 recorded exchange row status assigned");
    eq(e2Row.source, "exchange", "E2 recorded row source exchange");
    eq(e2Row.shift_exchange_request_id, approvedExchangeId, "E2 row linked to exchange transaction");

    // Admin recorded-only list mirrors the exchange rows and excludes swapped rows.
    const e1All = await api(
      "GET",
      `/hrm/schedules?employee_id=${e1.employeeId}&from=${D1}&to=${D2}&limit=10`,
      { token: adminToken },
    );
    eq(e1All.status, 200, "admin recorded schedules for E1");
    eq(e1All.data.schedules.length, 1, "admin list shows only E1 exchange row");
    eq(e1All.data.schedules[0].id, approvedE1ScheduleId, "admin E1 row is exchange row");
    const e2All = await api(
      "GET",
      `/hrm/schedules?employee_id=${e2.employeeId}&from=${D1}&to=${D2}&limit=10`,
      { token: adminToken },
    );
    eq(e2All.status, 200, "admin recorded schedules for E2");
    eq(e2All.data.schedules.length, 1, "admin list shows only E2 exchange row");
    eq(e2All.data.schedules[0].id, approvedE2ScheduleId, "admin E2 row is exchange row");

    // Confirmed exchange rows are managed by the exchange workflow only.
    const editExchange = await api("PATCH", `/hrm/schedules/${approvedE1ScheduleId}`, {
      token: adminToken,
      body: { shift_id: dayShiftId },
    });
    eq(editExchange.status, 409, "confirmed exchange schedule cannot be edited");
    const cancelExchange = await api("DELETE", `/hrm/schedules/${approvedE1ScheduleId}`, {
      token: adminToken,
    });
    eq(cancelExchange.status, 409, "confirmed exchange schedule cannot be cancelled directly");

    // A future legacy row (pre-generation era) is hidden from recorded-only views.
    const futureLegacyId = await seedLegacySchedule(e2.employeeId, dayShiftId, D3, "09:00", "17:00");
    const e2FutureAdmin = await api(
      "GET",
      `/hrm/schedules?employee_id=${e2.employeeId}&from=${D3}&to=${D3}&limit=10`,
      { token: adminToken },
    );
    eq(e2FutureAdmin.status, 200, "admin list future legacy date");
    eq(e2FutureAdmin.data.schedules.length, 0, "recorded-only admin list hides future non-exchange rows");
    const e2FutureSelf = await api("GET", `/hrm/me/schedules?from=${D3}&to=${D3}`, { token: e2.token });
    eq(e2FutureSelf.status, 200, "self list future legacy date");
    eq(e2FutureSelf.data.schedules.length, 0, "recorded-only self list hides future non-exchange rows");
    await deleteSchedulesById([futureLegacyId]);
  });

  await scenario(10, "Approved shift exchange causes no incorrect late or absence deduction in payroll", async () => {
    if (!approvedExchangeId) throw new Error("No approved exchange from scenario 8");
    if (!policyId) throw new Error("No test policy from scenario 5");

    // Attendance on the exchanged assignments: E1 works E2's evening shift,
    // E2 works E1's day shift. Attendance is linked to the existing exchange
    // rows and updates their outcome status without creating new schedules.
    const att1 = await api("POST", "/hrm/attendance", {
      token: adminToken,
      body: {
        employee_id: ctx.emp.e1.employeeId,
        work_date: D1,
        clock_in_at: `${D1}T13:00:00+06:00`,
        clock_out_at: `${D1}T21:00:00+06:00`,
      },
    });
    eq(att1.status, 201, "create E1 attendance on received D1 evening shift");
    eq(att1.data.record.status, "present", "E1 D1 attendance present");
    eq(num(att1.data.record.late_minutes), 0, "E1 D1 attendance on-time");
    eq(att1.data.record.schedule_id, approvedE1ScheduleId, "E1 attendance linked to exchange schedule");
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
    eq(att2.data.record.schedule_id, approvedE2ScheduleId, "E2 attendance linked to exchange schedule");

    const statusesAfterWork = await query<{ id: string; status: string }>(
      "SELECT id, status FROM employee_schedules WHERE id = ANY($1::uuid[])",
      [[approvedE1ScheduleId, approvedE2ScheduleId]],
    );
    for (const row of statusesAfterWork.rows) {
      eq(row.status, "worked", `exchange schedule ${row.id} marked worked after full shift`);
    }
    const rowCountsD1 = await fetchScheduleRowsForEmployeeDate(ctx.emp.e1.employeeId, D1);
    eq(rowCountsD1.length, 2, "E1 has legacy swapped row + one exchange row only");
    eq(
      rowCountsD1.filter((r) => r.status === "swapped").length,
      1,
      "E1 legacy row remains swapped",
    );
    eq(
      rowCountsD1.filter((r) => r.shift_exchange_request_id === approvedExchangeId).length,
      1,
      "attendance creates no additional exchange schedule row for E1",
    );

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

    for (const [key, expectedDate, expectedGross] of [
      ["e1", D1, 120000],
      ["e2", D1, 48000],
    ] as const) {
      const item = findItem(items, ctx.emp[key].employeeId);
      const breakdown = item.calculation_breakdown;
      eq(num(item.scheduled_days), 1, `${key} scheduled days after same-date exchange`);
      eq(num(item.present_days), 1, `${key} present days`);
      eq(num(item.absent_days), 0, `${key} zero absences after approved exchange`);
      eq(num(item.late_count), 0, `${key} zero late occurrences`);
      eq(num(item.late_deduction), 0, `${key} zero late deduction`);
      eq(num(item.absence_deduction), 0, `${key} zero absence deduction`);
      eq(num(item.total_deductions), 0, `${key} zero total deductions`);
      eq(num(item.gross_salary), expectedGross, `${key} gross per effective salary revision`);
      eq(num(item.net_pay), expectedGross, `${key} net equals gross with no deductions`);
      eq(num(breakdown.counts.swappedAwayDays), 0, `${key} exchanged day tracked as scheduled, not swapped away`);
      truthy(num(breakdown.counts.notScheduledDays) > 0, `${key} unscheduled calendar days ignored`);
      eq(breakdown.counts.expectedDaysSource, "employee_schedule", `${key} expected days source`);
      const days = breakdown.days as Array<{ date: string; kind: string }>;
      truthy(
        days.some((d) => d.date === expectedDate && d.kind === "present"),
        `${key} exchanged date marked present`,
      );
      truthy(
        !days.some((d) => d.kind === "shift_exchanged"),
        `${key} exchanged date not treated as swapped-away day`,
      );
      truthy(
        !days.some((d) => d.date === expectedDate && d.kind === "absent"),
        `${key} exchanged date not absent`,
      );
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

  // =========================================================================
  // Recurring-pattern / same-date exchange / daily post-day job scenarios
  // =========================================================================
  const allWeekdays = [0, 1, 2, 3, 4, 5, 6];
  const cleanWindow: string[] = [];
  {
    let cursor = addDays(today, 80);
    let guard = 0;
    while (cleanWindow.length < 24 && guard < 500) {
      const { rows } = await query<{ busy: boolean }>(
        `SELECT (
           EXISTS (SELECT 1 FROM employee_schedules WHERE work_date = $1::date)
           OR EXISTS (SELECT 1 FROM hrm_daily_schedule_runs WHERE work_date = $1::date)
           OR EXISTS (SELECT 1 FROM holidays WHERE holiday_date = $1::date)
           OR EXISTS (SELECT 1 FROM special_working_days WHERE work_date = $1::date)
           OR EXISTS (SELECT 1 FROM leave_requests
                      WHERE start_date <= $1::date AND end_date >= $1::date
                        AND status IN ('pending','approved'))
           OR EXISTS (SELECT 1 FROM shift_exchange_requests WHERE work_date = $1::date)
           OR EXISTS (SELECT 1 FROM attendance_records WHERE work_date = $1::date)
         ) AS busy`,
        [cursor],
      );
      if (rows[0]?.busy) cleanWindow.length = 0;
      else cleanWindow.push(cursor);
      cursor = addDays(cursor, 1);
      guard += 1;
    }
    if (cleanWindow.length < 24) {
      throw new Error("Could not find 24 consecutive clean calendar dates for schedule tests");
    }
  }
  const W = cleanWindow;

  const nonOverlapShiftRes = await api("POST", "/hrm/shifts", {
    token: adminToken,
    body: {
      name: `E2E NonOverlap ${RUN_ID}`,
      start_time: "18:00",
      end_time: "22:00",
      crosses_midnight: false,
      break_minutes: 0,
      grace_late_minutes: 0,
      grace_early_minutes: 0,
    },
  });
  eq(nonOverlapShiftRes.status, 201, "create non-overlapping shift");
  const nonOverlapShiftId: string = nonOverlapShiftRes.data.shift.id;

  const overnightShiftRes = await api("POST", "/hrm/shifts", {
    token: adminToken,
    body: {
      name: `E2E Overnight ${RUN_ID}`,
      start_time: "22:00",
      end_time: "01:00",
      crosses_midnight: true,
      break_minutes: 30,
      grace_late_minutes: 0,
      grace_early_minutes: 0,
    },
  });
  eq(overnightShiftRes.status, 201, "create overnight shift");
  const overnightShiftId: string = overnightShiftRes.data.shift.id;

  const createExtraEmployee = async (
    suffix: string,
    opts: {
      employment_type?: string;
      assigned_shift_id?: string | null;
      working_days?: number[] | null;
      joined_at?: string;
    } = {},
  ) => {
    const res = await api("POST", "/hrm/employees", {
      token: adminToken,
      body: {
        password: PASSWORD,
        joined_at: opts.joined_at ?? "2026-01-01",
        currency: "BDT",
        employment_type: opts.employment_type ?? "full_time",
        work_location: "Dhaka HQ",
        full_name: `E2E Extra ${suffix} ${RUN_ID}`,
        email: `${EMAIL_PREFIX}.${suffix}@example.com`,
        employee_code: `E2E-${RUN_ID}-${suffix}`.slice(0, 50),
        department: "Operations",
        designation: "Associate",
        basic_salary: 10000,
        house_rent_allowance: 0,
        medical_allowance: 0,
        transport_allowance: 0,
        other_allowances: 0,
        ...(opts.assigned_shift_id !== undefined
          ? { assigned_shift_id: opts.assigned_shift_id }
          : {}),
        ...(opts.working_days !== undefined ? { working_days: opts.working_days } : {}),
      },
    });
    eq(res.status, 201, `create extra employee ${suffix}`);
    const emp = res.data.employee;
    registerEmployee(emp.id, emp.user_id);
    const session = await login(emp.email, PASSWORD);
    return {
      employeeId: emp.id as string,
      userId: emp.user_id as string,
      email: emp.email as string,
      employeeCode: emp.employee_code as string,
      token: session.accessToken as string,
    };
  };

  const e6OffWeekday = weekdayOfDate(W[3]);
  const x5 = await createExtraEmployee("e5", {
    assigned_shift_id: nonOverlapShiftId,
    working_days: [weekdayOfDate(W[9])],
  });
  const x6 = await createExtraEmployee("e6", {
    assigned_shift_id: dayShiftId,
    working_days: allWeekdays.filter((d) => d !== e6OffWeekday),
  });
  const x7 = await createExtraEmployee("e7", {
    assigned_shift_id: dayShiftId,
    working_days: allWeekdays,
  });
  const x8 = await createExtraEmployee("e8", {
    assigned_shift_id: dayShiftId,
    working_days: allWeekdays,
  });
  const x9 = await createExtraEmployee("e9", {
    employment_type: "part_time",
    assigned_shift_id: dayShiftId,
    working_days: Array.from(
      new Set([weekdayOfDate(W[0]), weekdayOfDate(W[9])]),
    ).sort((a, b) => a - b),
  });
  const x10 = await createExtraEmployee("e10", {
    assigned_shift_id: overnightShiftId,
    working_days: allWeekdays,
  });
  const x11 = await createExtraEmployee("e11", {
    assigned_shift_id: dayShiftId,
    working_days: allWeekdays,
  });
  const x12 = await createExtraEmployee("e12", {
    assigned_shift_id: dayShiftId,
    working_days: allWeekdays,
  });
  const x13 = await createExtraEmployee("e13", {
    assigned_shift_id: dayShiftId,
    working_days: allWeekdays,
    joined_at: W[13],
  });

  const e7TerminateDate = addDays(W[8], -1);
  const e7Patch = await api("PATCH", `/hrm/employees/${x7.employeeId}`, {
    token: adminToken,
    body: { termination_date: e7TerminateDate },
  });
  eq(e7Patch.status, 200, "E7 remains active but outside employment range after date");
  eq(e7Patch.data.employee.status, "active", "E7 status remains active");
  eq(String(e7Patch.data.employee.termination_date).slice(0, 10), e7TerminateDate, "E7 termination date stored");

  const e8Patch = await api("PATCH", `/hrm/employees/${x8.employeeId}`, {
    token: adminToken,
    body: { status: "terminated", termination_date: today },
  });
  eq(e8Patch.status, 200, "E8 terminated");
  eq(e8Patch.data.employee.status, "terminated", "E8 status terminated");

  // =========================================================================
  // Scenario 21 — dynamic same-date exchange, approval & exchange outcomes
  // =========================================================================
  await scenario(21, "Same-date exchange resolves patterns, creates only exchanged-date rows, and records worked/attempt outcomes without extra schedules", async () => {
    const e1 = ctx.emp.e1;
    const e2 = ctx.emp.e2;
    const e3 = ctx.emp.e3;

    await setEmployeeWorkConfig(
      adminToken,
      e1.employeeId,
      { assigned_shift_id: dayShiftId, working_days: allWeekdays },
      "E1 configured with recurring day pattern",
    );
    await setEmployeeWorkConfig(
      adminToken,
      e2.employeeId,
      { assigned_shift_id: eveningShiftId, working_days: allWeekdays },
      "E2 configured with recurring evening pattern",
    );

    // Dynamic calendar exposes expected shift without materialising rows.
    const beforeCal = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${W[0]}&to=${W[0]}`,
      { token: e1.token },
    );
    eq(beforeCal.status, 200, "E1 calendar for exchange date");
    const calW0Before = (beforeCal.data.days as any[]).find((d) => d.date === W[0]);
    truthy(calW0Before, "W0 present in calendar");
    eq(calW0Before.selectable, true, "W0 initially selectable");
    eq(calW0Before.schedule.source, "weekly_pattern", "W0 schedule resolved from weekly pattern");
    eq(calW0Before.schedule.schedule_id, null, "W0 dynamic schedule has no row id");
    const preRowsW0 = await query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM employee_schedules WHERE work_date = $1::date",
      [W[0]],
    );
    eq(preRowsW0.rows[0].count, 0, "calendar creates no schedule rows on W0");

    // W0: create pending request, verify busy handling before approval.
    const reqW0 = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: {
        work_date: W[0],
        target_employee_id: e2.employeeId,
        requester_note: "E2E dynamic W0 exchange",
      },
    });
    eq(reqW0.status, 201, "E1 creates W0 exchange request from dynamic patterns");
    const reqW0Id = reqW0.data.request.id as string;
    eq(reqW0.data.request.status, "pending_target", "W0 request pending_target");
    eq(String(reqW0.data.request.work_date).slice(0, 10), W[0], "W0 work_date snapshot");
    eq(
      reqW0.data.request.requester_shift_name,
      `E2E Day ${RUN_ID}`,
      "W0 requester shift snapshot",
    );
    eq(
      reqW0.data.request.target_shift_name,
      `E2E Evening ${RUN_ID}`,
      "W0 target shift snapshot",
    );
    eq(reqW0.data.request.requester_employment_type, "full_time", "W0 requester employment type");
    eq(
      tsMs(reqW0.data.request.requester_scheduled_start),
      tsMs(`${W[0]}T09:00:00+06:00`),
      "W0 requester start snapshot",
    );
    eq(
      tsMs(reqW0.data.request.requester_scheduled_end),
      tsMs(`${W[0]}T17:00:00+06:00`),
      "W0 requester end snapshot",
    );
    eq(
      tsMs(reqW0.data.request.target_scheduled_start),
      tsMs(`${W[0]}T13:00:00+06:00`),
      "W0 target start snapshot",
    );
    eq(
      tsMs(reqW0.data.request.target_scheduled_end),
      tsMs(`${W[0]}T21:00:00+06:00`),
      "W0 target end snapshot",
    );
    eq(num(reqW0.data.request.requester_break_minutes), 0, "W0 requester break snapshot");
    eq(num(reqW0.data.request.target_break_minutes), 0, "W0 target break snapshot");
    eq(reqW0.data.request.requester_crosses_midnight, false, "W0 requester crosses snapshot");
    eq(reqW0.data.request.target_crosses_midnight, false, "W0 target crosses snapshot");

    const rowsAfterPendingW0 = await query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM employee_schedules WHERE work_date = $1::date",
      [W[0]],
    );
    eq(rowsAfterPendingW0.rows[0].count, 0, "pending exchange creates no schedule rows");

    const e1BusyCreateW0 = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: W[0], target_employee_id: x9.employeeId },
    });
    expectError(e1BusyCreateW0, 409, "already have a pending or confirmed shift exchange", "requester busy while pending");

    const e2BusyRequesterW0 = await api("POST", "/hrm/me/shift-exchanges", {
      token: e2.token,
      body: { work_date: W[0], target_employee_id: x9.employeeId },
    });
    expectError(e2BusyRequesterW0, 409, "already have a pending or confirmed shift exchange", "target busy as requester while pending");

    const x9BusyTargetW0 = await api("POST", "/hrm/me/shift-exchanges", {
      token: x9.token,
      body: { work_date: W[0], target_employee_id: e2.employeeId },
    });
    expectError(x9BusyTargetW0, 409, "already has a pending or confirmed shift exchange", "busy colleague blocked as target while pending");

    const x9ColleaguesW0Pending = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues?work_date=${W[0]}`,
      { token: x9.token },
    );
    eq(x9ColleaguesW0Pending.status, 200, "E9 lists colleagues while others busy");
    truthy(
      !(x9ColleaguesW0Pending.data.colleagues as any[]).some(
        (c) => c.employee_id === e1.employeeId || c.employee_id === e2.employeeId,
      ),
      "busy requester/target excluded from colleague list while pending",
    );

    const calW0Pending = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${W[0]}&to=${W[0]}`,
      { token: e1.token },
    );
    eq(calW0Pending.data.days[0].selectable, false, "W0 disabled while pending");
    eq(calW0Pending.data.days[0].reason, "existing_exchange", "W0 pending reason existing_exchange");

    const e1ColleaguesBusyW0 = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues?work_date=${W[0]}`,
      { token: e1.token },
    );
    expectError(e1ColleaguesBusyW0, 409, "already have a pending or confirmed shift exchange", "busy requester colleague list blocked");

    // Target accepts and E3 approver approves via secure single-use tokens.
    const targetTokenW0 = await notificationToken(e2.token, "hrm_shift_exchange_requested");
    const acceptW0 = await api("POST", `/hrm/shift-tokens/${targetTokenW0}/respond`, {
      token: e2.token,
      body: { action: "accept", note: "W0 target accepts" },
    });
    eq(acceptW0.status, 200, "W0 target accepts");
    eq(acceptW0.data.request.status, "pending_approval", "W0 pending_approval");
    const approverTokenW0 = await notificationToken(e3.token, "hrm_shift_exchange_pending_approval");
    const approveW0 = await api("POST", `/hrm/shift-tokens/${approverTokenW0}/respond`, {
      token: e3.token,
      body: { action: "approve", note: "W0 approver approves" },
    });
    eq(approveW0.status, 200, "W0 approver approves");
    eq(approveW0.data.request.status, "approved", "W0 approved");

    const rowsW0 = await query<any>(
      `SELECT * FROM employee_schedules
       WHERE shift_exchange_request_id = $1
       ORDER BY employee_id ASC`,
      [reqW0Id],
    );
    eq(rowsW0.rows.length, 2, "exactly two exchange rows created on W0");
    const e1W0Row = rowsW0.rows.find((r) => r.employee_id === e1.employeeId);
    const e2W0Row = rowsW0.rows.find((r) => r.employee_id === e2.employeeId);
    truthy(e1W0Row && e2W0Row, "one exchange row per employee on W0");
    eq(e1W0Row.shift_id, eveningShiftId, "E1 receives E2 evening shift");
    eq(e2W0Row.shift_id, dayShiftId, "E2 receives E1 day shift");
    eq(e1W0Row.status, "assigned", "E1 W0 exchange row active assigned");
    eq(e2W0Row.status, "assigned", "E2 W0 exchange row active assigned");
    eq(tsMs(e1W0Row.scheduled_start), tsMs(`${W[0]}T13:00:00+06:00`), "E1 W0 exchange start");
    eq(tsMs(e1W0Row.scheduled_end), tsMs(`${W[0]}T21:00:00+06:00`), "E1 W0 exchange end");
    eq(tsMs(e2W0Row.scheduled_start), tsMs(`${W[0]}T09:00:00+06:00`), "E2 W0 exchange start");
    eq(tsMs(e2W0Row.scheduled_end), tsMs(`${W[0]}T17:00:00+06:00`), "E2 W0 exchange end");
    eq(num(e1W0Row.break_minutes), 0, "E1 W0 exchange break snapshot");
    eq(e1W0Row.crosses_midnight, false, "E1 W0 exchange crosses snapshot");
    const totalRowsW0 = await query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM employee_schedules WHERE work_date = $1::date",
      [W[0]],
    );
    eq(totalRowsW0.rows[0].count, 2, "exchange creates only the two needed rows on W0");
    const rowsW1Before = await query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM employee_schedules WHERE work_date = $1::date",
      [W[1]],
    );
    eq(rowsW1Before.rows[0].count, 0, "approval does not generate rows for other dates");

    // Recorded-only views show confirmed future exchange rows, never future pattern days.
    const e1RecordedW0 = await api("GET", `/hrm/me/schedules?from=${W[0]}&to=${W[0]}`, {
      token: e1.token,
    });
    eq(e1RecordedW0.status, 200, "E1 self recorded list W0");
    eq(e1RecordedW0.data.schedules.length, 1, "E1 recorded list shows only exchange row");
    eq(e1RecordedW0.data.schedules[0].id, e1W0Row.id, "E1 recorded row id");
    eq(e1RecordedW0.data.schedules[0].source, "exchange", "E1 recorded row source exchange");
    eq(e1RecordedW0.data.schedules[0].is_derived, false, "E1 recorded row persisted");
    eq(e1RecordedW0.data.schedules[0].shift_exchange_request_id, reqW0Id, "E1 recorded row exchange link");
    const e1AdminW0 = await api(
      "GET",
      `/hrm/schedules?employee_id=${e1.employeeId}&from=${W[0]}&to=${W[0]}&limit=10`,
      { token: adminToken },
    );
    eq(e1AdminW0.status, 200, "admin recorded list W0");
    eq(e1AdminW0.data.schedules.length, 1, "admin recorded list shows only exchange row");
    eq(e1AdminW0.data.schedules[0].id, e1W0Row.id, "admin recorded row id");
    const e1FuturePattern = await api("GET", `/hrm/me/schedules?from=${W[3]}&to=${W[3]}`, {
      token: e1.token,
    });
    eq(e1FuturePattern.status, 200, "E1 self recorded list future pattern date");
    eq(e1FuturePattern.data.schedules.length, 0, "future pattern day is not materialized in recorded list");

    // Confirmed exchange stays busy and calendar disabled.
    const e9ColleaguesW0Confirmed = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues?work_date=${W[0]}`,
      { token: x9.token },
    );
    eq(e9ColleaguesW0Confirmed.status, 200, "E9 colleagues after confirmation");
    truthy(
      !(e9ColleaguesW0Confirmed.data.colleagues as any[]).some(
        (c) => c.employee_id === e1.employeeId || c.employee_id === e2.employeeId,
      ),
      "confirmed exchange employees excluded from colleague list",
    );
    const e9BusyConfirmed = await api("POST", "/hrm/me/shift-exchanges", {
      token: x9.token,
      body: { work_date: W[0], target_employee_id: e2.employeeId },
    });
    expectError(e9BusyConfirmed, 409, "already has a pending or confirmed shift exchange", "confirmed busy target blocked");
    const calW0Confirmed = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${W[0]}&to=${W[0]}`,
      { token: e1.token },
    );
    eq(calW0Confirmed.data.days[0].reason, "existing_exchange", "confirmed exchange calendar reason");

    // Exchange clock-in/out on W0: E1 works E2's evening shift 13:00-21:00.
    const e1InW0 = await HrmWorkforceService.selfClockIn(
      await employeeRecord(e1.employeeId),
      "W0 exchange clock in",
      empActor(e1),
      dhakaTime(W[0], "12:58"),
    );
    eq(e1InW0.schedule_id, e1W0Row.id, "E1 exchange clock-in links existing exchange schedule");
    eq(String(e1InW0.work_date).slice(0, 10), W[0], "E1 exchange attendance on W0");
    const e1RowsAfterIn = await fetchScheduleRowsForEmployeeDate(e1.employeeId, W[0]);
    eq(e1RowsAfterIn.length, 1, "exchange clock-in creates no additional schedule row");
    eq(e1RowsAfterIn[0].status, "assigned", "exchange row waits for completion");
    const e1OutW0 = await HrmWorkforceService.selfClockOut(
      await employeeRecord(e1.employeeId),
      "W0 exchange clock out",
      empActor(e1),
      dhakaTime(W[0], "21:05"),
    );
    eq(e1OutW0.id, e1InW0.id, "E1 exchange clock-out updates same attendance");
    eq(e1OutW0.schedule_id, e1W0Row.id, "E1 exchange attendance stays linked to exchange row");
    eq(tsMs(e1OutW0.clock_in_at), tsMs(e1InW0.clock_in_at), "E1 exchange clock-in preserved");
    const e1RowsAfterOut = await fetchScheduleRowsForEmployeeDate(e1.employeeId, W[0]);
    eq(e1RowsAfterOut.length, 1, "exchange clock-out creates no extra schedule row");
    eq(e1RowsAfterOut[0].status, "worked", "exchange completion at/after end records worked");
    const totalRowsW0After = await query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM employee_schedules WHERE work_date = $1::date",
      [W[0]],
    );
    eq(totalRowsW0After.rows[0].count, 2, "clock-in/out leaves only exchange rows on W0");
    const e2W0After = await query<{ status: string }>(
      "SELECT status FROM employee_schedules WHERE id = $1",
      [e2W0Row.id],
    );
    eq(e2W0After.rows[0].status, "assigned", "other employee's W0 exchange row untouched");

    // W1: another exchange, early clock-out on exchanged shift => attempt.
    const reqW1 = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: W[1], target_employee_id: e2.employeeId, requester_note: "E2E dynamic W1 exchange" },
    });
    eq(reqW1.status, 201, "E1 creates W1 exchange request");
    const reqW1Id = reqW1.data.request.id as string;
    const targetTokenW1 = await notificationToken(e2.token, "hrm_shift_exchange_requested");
    const acceptW1 = await api("POST", `/hrm/shift-tokens/${targetTokenW1}/respond`, {
      token: e2.token,
      body: { action: "accept", note: "W1 target accepts" },
    });
    eq(acceptW1.status, 200, "W1 target accepts");
    const approverTokenW1 = await notificationToken(e3.token, "hrm_shift_exchange_pending_approval");
    const approveW1 = await api("POST", `/hrm/shift-tokens/${approverTokenW1}/respond`, {
      token: e3.token,
      body: { action: "approve", note: "W1 approver approves" },
    });
    eq(approveW1.status, 200, "W1 approver approves");
    eq(approveW1.data.request.status, "approved", "W1 approved");
    const rowsW1 = await query<any>(
      `SELECT * FROM employee_schedules
       WHERE shift_exchange_request_id = $1
       ORDER BY employee_id ASC`,
      [reqW1Id],
    );
    eq(rowsW1.rows.length, 2, "exactly two exchange rows created on W1");
    const e1W1Row = rowsW1.rows.find((r) => r.employee_id === e1.employeeId);
    const e2W1Row = rowsW1.rows.find((r) => r.employee_id === e2.employeeId);
    truthy(e1W1Row && e2W1Row, "W1 exchange rows for both employees");
    eq(e2W1Row.shift_id, dayShiftId, "E2 W1 receives E1 day shift");

    const e2InW1 = await HrmWorkforceService.selfClockIn(
      await employeeRecord(e2.employeeId),
      "W1 exchange clock in",
      empActor(e2),
      dhakaTime(W[1], "08:55"),
    );
    eq(e2InW1.schedule_id, e2W1Row.id, "E2 exchange clock-in links W1 exchange row");
    eq(e2InW1.work_date ? String(e2InW1.work_date).slice(0, 10) : "", W[1], "E2 W1 attendance date");
    const e2RowsW1In = await fetchScheduleRowsForEmployeeDate(e2.employeeId, W[1]);
    eq(e2RowsW1In.length, 1, "E2 exchange clock-in creates no extra row");
    const e2OutW1 = await HrmWorkforceService.selfClockOut(
      await employeeRecord(e2.employeeId),
      "W1 early exchange clock out",
      empActor(e2),
      dhakaTime(W[1], "15:00"),
    );
    eq(e2OutW1.schedule_id, e2W1Row.id, "E2 early clock-out keeps exchange link");
    const e2RowsW1Out = await fetchScheduleRowsForEmployeeDate(e2.employeeId, W[1]);
    eq(e2RowsW1Out.length, 1, "E2 early clock-out creates no extra row");
    eq(e2RowsW1Out[0].status, "attempt", "exchange completion before end records attempt");

    // W2: pending_approval cancellation by requester, token revocation, no rows.
    const reqW2 = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: W[2], target_employee_id: e2.employeeId, requester_note: "E2E W2 cancel" },
    });
    eq(reqW2.status, 201, "E1 creates W2 exchange request");
    const reqW2Id = reqW2.data.request.id as string;
    const targetTokenW2 = await notificationToken(e2.token, "hrm_shift_exchange_requested");
    const acceptW2 = await api("POST", `/hrm/shift-tokens/${targetTokenW2}/respond`, {
      token: e2.token,
      body: { action: "accept", note: "W2 target accepts" },
    });
    eq(acceptW2.status, 200, "W2 target accepts");
    eq(acceptW2.data.request.status, "pending_approval", "W2 pending_approval");
    const approverTokenW2 = await notificationToken(e3.token, "hrm_shift_exchange_pending_approval");
    const otherCancelW2 = await api("PATCH", `/hrm/me/shift-exchanges/${reqW2Id}/cancel`, {
      token: e2.token,
      body: { reason: "Not mine" },
    });
    expectError(otherCancelW2, 403, "only cancel your own", "non-requester cannot cancel pending exchange");
    const cancelW2 = await api("PATCH", `/hrm/me/shift-exchanges/${reqW2Id}/cancel`, {
      token: e1.token,
      body: { reason: "W2 requester cancel" },
    });
    eq(cancelW2.status, 200, "requester cancels pending_approval exchange");
    eq(cancelW2.data.request.status, "cancelled", "W2 cancelled");
    const revokeW2 = await api("GET", `/hrm/shift-tokens/${approverTokenW2}`, { token: e3.token });
    eq(revokeW2.status, 410, "cancelled exchange revokes approver token");
    const cancelAgainW2 = await api("PATCH", `/hrm/me/shift-exchanges/${reqW2Id}/cancel`, {
      token: e1.token,
      body: { reason: "again" },
    });
    eq(cancelAgainW2.status, 409, "cancelled exchange cannot cancel again");
    const rowsW2 = await query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM employee_schedules WHERE work_date = $1::date",
      [W[2]],
    );
    eq(rowsW2.rows[0].count, 0, "cancelled pending exchange creates no schedule rows");
    const calW2After = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${W[2]}&to=${W[2]}`,
      { token: e1.token },
    );
    eq(calW2After.data.days[0].selectable, true, "cancelled exchange frees the date");
  });

  // =========================================================================
  // Scenario 22 — calendar, colleague availability, details and validation
  // =========================================================================
  await scenario(22, "Exchange calendar, colleague availability, selected-shift details and validation never materialize schedules", async () => {
    const e1 = ctx.emp.e1;
    const e2 = ctx.emp.e2;
    const e3 = ctx.emp.e3;

    // Calendar disabled reasons and month/range handling.
    const todayRange = `${addDays(today, -2)}`; // keep dates as strings
    void todayRange;
    const calPastToday = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${addDays(today, -2)}&to=${addDays(today, 5)}`,
      { token: e1.token },
    );
    eq(calPastToday.status, 200, "calendar past..future range");
    const calPast = (calPastToday.data.days as any[]).find((d) => d.date === addDays(today, -2));
    const calToday = (calPastToday.data.days as any[]).find((d) => d.date === today);
    const calTomorrow = (calPastToday.data.days as any[]).find((d) => d.date === addDays(today, 1));
    truthy(calPast && calToday && calTomorrow, "calendar includes past/today/tomorrow");
    eq(calPast.selectable, false, "past day not selectable");
    eq(calPast.reason, "past", "past day reason past");
    eq(calToday.selectable, false, "today not selectable");
    eq(calToday.reason, "today", "today reason today");
    eq(calTomorrow.selectable, true, "tomorrow selectable for configured E1");
    eq(calTomorrow.schedule.source, "weekly_pattern", "tomorrow resolved dynamically");
    eq(calTomorrow.schedule.schedule_id, null, "tomorrow dynamic schedule has no materialized row");

    const monthCal = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?month=${today.slice(0, 7)}`,
      { token: e1.token },
    );
    eq(monthCal.status, 200, "calendar month query");
    truthy(
      String(monthCal.data.from).startsWith(`${today.slice(0, 7)}-01`),
      "month query starts at first of month",
    );
    const monthToday = (monthCal.data.days as any[]).find((d) => d.date === today);
    truthy(monthToday, "month query includes today");
    eq(monthToday.reason, "today", "month query today reason");

    const tooLongCal = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${today}&to=${addDays(today, 62)}`,
      { token: e1.token },
    );
    expectError(tooLongCal, 400, "Calendar range cannot exceed 62 days.", "calendar max 62 days");
    const reversedCal = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${addDays(today, 5)}&to=${today}`,
      { token: e1.token },
    );
    expectError(reversedCal, 400, "to date must be on or after from date.", "calendar reversed range");

    // Setup holiday, leave, exceptions on dedicated clean dates.
    const holCreate = await api("POST", "/hrm/holidays", {
      token: adminToken,
      body: { holiday_date: W[4], name: `E2E Exchange Holiday ${RUN_ID}`, is_paid: true },
    });
    eq(holCreate.status, 201, "create holiday on W4");

    const leaveE6W5 = await applyAndApproveLeave(
      adminToken,
      x6.token,
      unpaidType.id,
      W[5],
      "E2E E6 availability leave",
    );
    truthy(leaveE6W5, "E6 leave approved W5");
    const e6AttW5 = await fetchAttendanceForEmployeeDate(x6.employeeId, W[5]);
    truthy(e6AttW5 && e6AttW5.status === "absent", "approved leave syncs absent attendance");

    const leaveE1W6 = await applyAndApproveLeave(
      adminToken,
      e1.token,
      unpaidType.id,
      W[6],
      "E2E E1 requester leave",
    );
    truthy(leaveE1W6, "E1 leave approved W6");

    // Per-date calendar reasons on the clean window.
    const calWindow = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${W[0]}&to=${W[9]}`,
      { token: e1.token },
    );
    eq(calWindow.status, 200, "E1 calendar W0..W9");
    const dayMap = new Map<string, any>((calWindow.data.days as any[]).map((d) => [d.date, d]));
    eq(dayMap.get(W[0])?.reason, "existing_exchange", "W0 confirmed exchange reason");
    eq(dayMap.get(W[1])?.reason, "existing_exchange", "W1 confirmed exchange reason");
    eq(dayMap.get(W[2])?.selectable, true, "W2 selectable after cancelled request");
    eq(dayMap.get(W[3])?.selectable, true, "W3 working day selectable");
    eq(dayMap.get(W[3])?.schedule.source, "weekly_pattern", "W3 dynamic schedule source");
    eq(dayMap.get(W[3])?.schedule.schedule_id, null, "W3 dynamic schedule id null");
    eq(dayMap.get(W[4])?.selectable, false, "W4 holiday disabled");
    eq(dayMap.get(W[4])?.reason, "holiday", "W4 reason holiday");
    eq(dayMap.get(W[5])?.selectable, true, "W5 selectable for E1");
    eq(dayMap.get(W[6])?.selectable, false, "W6 leave disabled");
    eq(dayMap.get(W[6])?.reason, "leave", "W6 reason leave");
    eq(dayMap.get(W[9])?.selectable, true, "W9 selectable");
    eq(dayMap.get(W[9])?.schedule.source, "weekly_pattern", "W9 dynamic source");
    eq(dayMap.get(W[9])?.schedule.schedule_id, null, "W9 schedule not materialized");

    const calE6W3 = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${W[3]}&to=${W[5]}`,
      { token: x6.token },
    );
    eq(calE6W3.status, 200, "E6 calendar W3..W5");
    const e6Days = new Map<string, any>((calE6W3.data.days as any[]).map((d) => [d.date, d]));
    eq(e6Days.get(W[3])?.selectable, false, "E6 weekly off disabled");
    eq(e6Days.get(W[3])?.reason, "weekly_off", "E6 weekly off reason");
    eq(e6Days.get(W[5])?.selectable, false, "E6 leave disabled");
    eq(e6Days.get(W[5])?.reason, "leave", "E6 leave reason");

    const calE3W7 = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${W[7]}&to=${W[7]}`,
      { token: e3.token },
    );
    eq(calE3W7.status, 200, "E3 unconfigured calendar");
    eq(calE3W7.data.days[0].selectable, false, "E3 no schedule disabled");
    eq(calE3W7.data.days[0].reason, "no_schedule", "E3 no_schedule reason");

    const calE7W8 = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${W[8]}&to=${W[8]}`,
      { token: x7.token },
    );
    eq(calE7W8.status, 200, "E7 out-of-employment calendar");
    eq(calE7W8.data.days[0].selectable, false, "E7 not eligible disabled");
    eq(calE7W8.data.days[0].reason, "no_schedule", "E7 not eligible reason no_schedule");

    // Colleagues list: only genuinely available overlapping colleagues.
    const colleaguesW9 = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues?work_date=${W[9]}`,
      { token: e1.token },
    );
    eq(colleaguesW9.status, 200, "E1 colleagues W9");
    const reqSchedW9 = colleaguesW9.data.requester_schedule;
    eq(reqSchedW9.employment_type_label, "Full-time", "requester type label Full-time");
    eq(reqSchedW9.shift_id, dayShiftId, "requester shift day");
    eq(tsMs(reqSchedW9.scheduled_start), tsMs(`${W[9]}T09:00:00+06:00`), "requester W9 start");
    eq(tsMs(reqSchedW9.scheduled_end), tsMs(`${W[9]}T17:00:00+06:00`), "requester W9 end");
    const listW9: any[] = colleaguesW9.data.colleagues;
    const listIdsW9 = new Set(listW9.map((c) => c.employee_id));
    truthy(listIdsW9.has(e2.employeeId), "E2 overlapping evening colleague listed");
    truthy(listIdsW9.has(x6.employeeId), "E6 working colleague listed");
    truthy(listIdsW9.has(x9.employeeId), "E9 part-time overlapping colleague listed");
    truthy(!listIdsW9.has(e3.employeeId), "unconfigured E3 excluded");
    truthy(!listIdsW9.has(x5.employeeId), "non-overlapping E5 excluded");
    truthy(!listIdsW9.has(x7.employeeId), "out-of-employment E7 excluded");
    truthy(!listIdsW9.has(x8.employeeId), "terminated E8 excluded");
    truthy(!listIdsW9.has(e1.employeeId), "requester excluded");
    truthy(
      listW9.every((c) => schedulesOverlap(reqSchedW9, c.schedule)),
      "every listed colleague schedule overlaps requester",
    );
    truthy(
      listW9.every((c) => c.schedule.status === "assigned" && c.schedule.schedule_id === null),
      "listed colleague schedules are dynamic expected shifts",
    );
    const e9Listed = listW9.find((c) => c.employee_id === x9.employeeId);
    eq(e9Listed.schedule.employment_type_label, "Part-time", "E9 part-time label in colleague list");

    // Selected colleague detail returns date-specific snapshots.
    const detailE2W9 = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues/${e2.employeeId}?work_date=${W[9]}`,
      { token: e1.token },
    );
    eq(detailE2W9.status, 200, "E1 selects E2 on W9");
    eq(detailE2W9.data.employee.id, e2.employeeId, "selected colleague id");
    eq(detailE2W9.data.employee.full_name, `E2E Employee Two ${RUN_ID}`, "selected colleague name");
    const e2DetailSched = detailE2W9.data.schedule;
    eq(e2DetailSched.shift_id, eveningShiftId, "selected colleague shift id");
    eq(e2DetailSched.shift_name, `E2E Evening ${RUN_ID}`, "selected colleague shift name");
    eq(e2DetailSched.employment_type_label, "Full-time", "selected colleague type label");
    eq(tsMs(e2DetailSched.scheduled_start), tsMs(`${W[9]}T13:00:00+06:00`), "selected colleague start");
    eq(tsMs(e2DetailSched.scheduled_end), tsMs(`${W[9]}T21:00:00+06:00`), "selected colleague end");
    eq(num(e2DetailSched.break_minutes), 0, "selected colleague break snapshot");
    eq(e2DetailSched.crosses_midnight, false, "selected colleague crosses snapshot");
    eq(e2DetailSched.source, "weekly_pattern", "selected colleague source weekly pattern");
    eq(e2DetailSched.schedule_id, null, "selected colleague schedule not materialized");
    eq(e2DetailSched.status, "assigned", "selected colleague expected status");

    const detailE9W9 = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues/${x9.employeeId}?work_date=${W[9]}`,
      { token: e1.token },
    );
    eq(detailE9W9.status, 200, "E1 selects part-time E9 on W9");
    eq(detailE9W9.data.schedule.employment_type_label, "Part-time", "selected colleague Part-time label");
    eq(detailE9W9.data.schedule.shift_id, dayShiftId, "selected colleague E9 day shift");

    // Colleague detail error cases.
    const detailNonOverlap = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues/${x5.employeeId}?work_date=${W[9]}`,
      { token: e1.token },
    );
    expectError(
      detailNonOverlap,
      409,
      "This colleague's shift does not overlap with your shift on this date.",
      "detail non-overlapping colleague rejected",
    );
    const detailNoSchedule = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues/${e3.employeeId}?work_date=${W[9]}`,
      { token: e1.token },
    );
    expectError(
      detailNoSchedule,
      409,
      "This colleague does not have a scheduled working shift on this date.",
      "detail colleague without schedule rejected",
    );
    const detailLeave = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues/${x6.employeeId}?work_date=${W[5]}`,
      { token: e1.token },
    );
    expectError(detailLeave, 409, "This colleague is on approved leave on this date.", "detail colleague on leave rejected");
    const detailOff = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues/${x6.employeeId}?work_date=${W[3]}`,
      { token: e1.token },
    );
    expectError(detailOff, 409, "This colleague is off on this date.", "detail colleague weekly off rejected");
    const detailNotEmployed = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues/${x7.employeeId}?work_date=${W[8]}`,
      { token: e1.token },
    );
    expectError(detailNotEmployed, 409, "This colleague is not employed on this date.", "detail colleague outside employment rejected");
    const detailTerminated = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues/${x8.employeeId}?work_date=${W[9]}`,
      { token: e1.token },
    );
    expectError(detailTerminated, 404, "Employee not found.", "detail terminated colleague not found");
    const detailSelf = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues/${e1.employeeId}?work_date=${W[9]}`,
      { token: e1.token },
    );
    expectError(detailSelf, 400, "Select another employee", "detail self rejected");
    const detailMissing = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues/00000000-0000-0000-0000-000000000001?work_date=${W[9]}`,
      { token: e1.token },
    );
    expectError(detailMissing, 404, "Employee not found.", "detail missing colleague not found");

    // Colleague list error cases.
    const colleaguesToday = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues?work_date=${today}`,
      { token: e1.token },
    );
    expectError(colleaguesToday, 400, "at least one calendar day in advance", "colleagues today rejected");
    const colleaguesPast = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues?work_date=${addDays(today, -1)}`,
      { token: e1.token },
    );
    expectError(colleaguesPast, 400, "at least one calendar day in advance", "colleagues past rejected");
    const colleaguesNoSchedule = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues?work_date=${W[9]}`,
      { token: e3.token },
    );
    expectError(colleaguesNoSchedule, 400, "You do not have a scheduled working shift on the selected date.", "colleagues unconfigured requester rejected");
    const colleaguesOff = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues?work_date=${W[3]}`,
      { token: x6.token },
    );
    expectError(colleaguesOff, 400, "You do not have a scheduled working shift on the selected date.", "colleagues weekly-off requester rejected");
    const colleaguesLeave = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues?work_date=${W[6]}`,
      { token: e1.token },
    );
    expectError(colleaguesLeave, 400, "The selected date falls within your approved leave.", "colleagues requester on leave rejected");
    const colleaguesHoliday = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues?work_date=${W[4]}`,
      { token: e1.token },
    );
    expectError(colleaguesHoliday, 400, "The selected date is a company holiday.", "colleagues requester on holiday rejected");
    const colleaguesBusy = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues?work_date=${W[0]}`,
      { token: e1.token },
    );
    expectError(colleaguesBusy, 409, "already have a pending or confirmed shift exchange", "colleagues busy requester rejected");

    // Create validation errors.
    const createToday = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: today, target_employee_id: e2.employeeId },
    });
    expectError(createToday, 400, "Shift exchanges must be requested at least one calendar day in advance.", "create today rejected");
    const createPast = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: addDays(today, -1), target_employee_id: e2.employeeId },
    });
    expectError(createPast, 400, "Shift exchanges must be requested at least one calendar day in advance.", "create past rejected");
    const createSelf = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: W[9], target_employee_id: e1.employeeId },
    });
    expectError(createSelf, 400, "You cannot request a shift exchange with yourself.", "create self rejected");
    const createHoliday = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: W[4], target_employee_id: e2.employeeId },
    });
    expectError(createHoliday, 400, "The selected date is a company holiday.", "create requester holiday rejected");
    const createRequesterLeave = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: W[6], target_employee_id: e2.employeeId },
    });
    expectError(createRequesterLeave, 400, "The selected date falls within your approved leave.", "create requester leave rejected");
    const createRequesterNoSchedule = await api("POST", "/hrm/me/shift-exchanges", {
      token: e3.token,
      body: { work_date: W[9], target_employee_id: e2.employeeId },
    });
    expectError(createRequesterNoSchedule, 400, "You do not have a scheduled working shift on the selected date.", "create unconfigured requester rejected");
    const createRequesterOff = await api("POST", "/hrm/me/shift-exchanges", {
      token: x6.token,
      body: { work_date: W[3], target_employee_id: e1.employeeId },
    });
    expectError(createRequesterOff, 400, "You do not have a scheduled working shift on the selected date.", "create weekly-off requester rejected");
    const createMissingTarget = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: W[9], target_employee_id: "00000000-0000-0000-0000-000000000001" },
    });
    expectError(createMissingTarget, 404, "Target employee not found.", "create missing target rejected");
    const createTerminatedTarget = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: W[9], target_employee_id: x8.employeeId },
    });
    expectError(createTerminatedTarget, 400, "Cannot exchange shifts with a terminated employee.", "create terminated target rejected");
    const createNotEmployed = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: W[8], target_employee_id: x7.employeeId },
    });
    expectError(createNotEmployed, 409, "The selected colleague is not employed on this date.", "create target outside employment rejected");
    const createTargetOff = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: W[3], target_employee_id: x6.employeeId },
    });
    expectError(createTargetOff, 409, "The selected colleague is off on this date.", "create weekly-off target rejected");
    const createTargetLeave = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: W[5], target_employee_id: x6.employeeId },
    });
    expectError(createTargetLeave, 409, "The selected colleague is on approved leave on this date.", "create leave target rejected");
    const createTargetNoSchedule = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: W[9], target_employee_id: e3.employeeId },
    });
    expectError(createTargetNoSchedule, 409, "The selected colleague does not have a scheduled working shift on this date.", "create target without schedule rejected");
    const createNonOverlap = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: { work_date: W[9], target_employee_id: x5.employeeId },
    });
    expectError(
      createNonOverlap,
      409,
      "Your shift and the selected colleague's shift must overlap in time on this date.",
      "create non-overlapping target rejected",
    );

    // No calendar/availability/validation call materialized a schedule row.
    const rowsW3toW9 = await countSchedulesOnDates(ctx.employeeIds as string[], W.slice(3, 10));
    eq(rowsW3toW9, 0, "availability/validation calls never materialize schedules on W3..W9");
    const e1SelfW3toW9 = await api(
      "GET",
      `/hrm/me/schedules?from=${W[3]}&to=${W[9]}&limit=100`,
      { token: e1.token },
    );
    eq(e1SelfW3toW9.status, 200, "E1 recorded list W3..W9");
    eq(e1SelfW3toW9.data.schedules.length, 0, "recorded list shows no future pattern rows");
    const adminW3toW9 = await api(
      "GET",
      `/hrm/schedules?employee_id=${e1.employeeId}&from=${W[3]}&to=${W[9]}&limit=100`,
      { token: adminToken },
    );
    eq(adminW3toW9.status, 200, "admin recorded list W3..W9");
    eq(adminW3toW9.data.schedules.length, 0, "admin recorded list shows no future pattern rows");
  });

  // =========================================================================
  // Scenario 23 — admin mutation guards, pending-target cancel & legacy rows
  // =========================================================================
  await scenario(23, "Admin schedule generation stays disabled, pending-target cancellation frees the date, and legacy rows remain editable until finalized", async () => {
    const e1 = ctx.emp.e1;
    const e2 = ctx.emp.e2;
    const e3 = ctx.emp.e3;

    // Manual creation / bulk generation endpoints stay forbidden.
    const manualCreate = await api("POST", "/hrm/schedules", {
      token: adminToken,
      body: { employee_id: x12.employeeId, shift_id: dayShiftId, work_date: W[19] },
    });
    expectError(manualCreate, 403, "Manual schedule creation is disabled", "manual schedule create forbidden");
    const bulkCreate = await api("POST", "/hrm/schedules/bulk", {
      token: adminToken,
      body: {
        employee_ids: [x12.employeeId],
        shift_id: dayShiftId,
        work_dates: [W[19], W[20]],
      },
    });
    expectError(bulkCreate, 403, "Bulk schedule creation is disabled", "bulk schedule create forbidden");
    eq(
      await countSchedulesOnDates([x12.employeeId], [W[19], W[20]]),
      0,
      "rejected admin schedule generation creates no rows",
    );

    // Pending_target exchange cancellation by requester.
    const calW18Before = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${W[18]}&to=${W[18]}`,
      { token: e1.token },
    );
    eq(calW18Before.status, 200, "E1 calendar W18 before request");
    eq(calW18Before.data.days[0].selectable, true, "W18 selectable before request");
    eq(calW18Before.data.days[0].reason, null, "W18 selectable reason null");
    eq(calW18Before.data.days[0].schedule.source, "weekly_pattern", "W18 resolved dynamically");

    const reqW18 = await api("POST", "/hrm/me/shift-exchanges", {
      token: e1.token,
      body: {
        work_date: W[18],
        target_employee_id: e2.employeeId,
        requester_note: "W18 pending target cancel",
      },
    });
    eq(reqW18.status, 201, "E1 creates W18 pending_target request");
    const reqW18Id = reqW18.data.request.id as string;
    eq(reqW18.data.request.status, "pending_target", "W18 request pending_target");
    const targetTokenW18 = await notificationToken(e2.token, "hrm_shift_exchange_requested");

    const calW18Pending = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${W[18]}&to=${W[18]}`,
      { token: e1.token },
    );
    eq(calW18Pending.data.days[0].selectable, false, "W18 disabled while pending_target");
    eq(calW18Pending.data.days[0].reason, "existing_exchange", "W18 pending reason existing_exchange");

    const colsBusyW18 = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues?work_date=${W[18]}`,
      { token: e2.token },
    );
    expectError(
      colsBusyW18,
      409,
      "already have a pending or confirmed shift exchange",
      "target busy as requester while pending_target",
    );

    const cancelW18 = await api("PATCH", `/hrm/me/shift-exchanges/${reqW18Id}/cancel`, {
      token: e1.token,
      body: { reason: "Cancel while waiting for target" },
    });
    eq(cancelW18.status, 200, "requester cancels pending_target exchange");
    eq(cancelW18.data.request.status, "cancelled", "W18 request cancelled");

    const revokedPreviewW18 = await api("GET", `/hrm/shift-tokens/${targetTokenW18}`, {
      token: e2.token,
    });
    expectError(revokedPreviewW18, 410, "revoked", "pending_target cancel revokes target token");
    const revokedRespondW18 = await api("POST", `/hrm/shift-tokens/${targetTokenW18}/respond`, {
      token: e2.token,
      body: { action: "accept" },
    });
    expectError(revokedRespondW18, 410, "revoked", "revoked target token cannot accept");
    eq(
      await countSchedulesOnDates([e1.employeeId, e2.employeeId], [W[18]]),
      0,
      "pending_target cancellation creates no schedule rows",
    );

    const calW18After = await api(
      "GET",
      `/hrm/me/shift-exchanges/calendar?from=${W[18]}&to=${W[18]}`,
      { token: e1.token },
    );
    eq(calW18After.data.days[0].selectable, true, "W18 selectable after cancellation");
    eq(calW18After.data.days[0].reason, null, "W18 reason null after cancellation");
    const colsAfterW18 = await api(
      "GET",
      `/hrm/me/shift-exchanges/colleagues?work_date=${W[18]}`,
      { token: e2.token },
    );
    eq(colsAfterW18.status, 200, "E2 lists colleagues after cancellation");
    truthy(
      (colsAfterW18.data.colleagues as any[]).some((c) => c.employee_id === e1.employeeId),
      "E1 is available for E2 again after pending_target cancellation",
    );

    // Legacy explicit row: partial unique index + update/cancel lifecycle.
    const legacyW19Id = await seedLegacyScheduleWithStatus(
      e3.employeeId,
      dayShiftId,
      W[19],
      "09:00",
      "17:00",
      "assigned",
    );
    let dupCode = "";
    let dupConstraint = "";
    try {
      await seedLegacyScheduleWithStatus(
        e3.employeeId,
        dayShiftId,
        W[19],
        "10:00",
        "18:00",
        "assigned",
      );
    } catch (err: any) {
      dupCode = String(err?.code ?? "");
      dupConstraint = String(err?.constraint ?? "");
    }
    eq(dupCode, "23505", "duplicate active schedule on employee/date rejected by unique index");
    truthy(
      dupConstraint.includes("uq_employee_schedules_record_date"),
      `duplicate constraint expected uq_employee_schedules_record_date, got ${dupConstraint}`,
    );

    const updateLegacy = await api("PATCH", `/hrm/schedules/${legacyW19Id}`, {
      token: adminToken,
      body: { shift_id: eveningShiftId },
    });
    eq(updateLegacy.status, 200, "legacy assigned row can be edited");
    eq(updateLegacy.data.schedule.shift_id, eveningShiftId, "legacy row updated shift");
    eq(
      tsMs(updateLegacy.data.schedule.scheduled_start),
      tsMs(`${W[19]}T13:00:00+06:00`),
      "legacy row updated start",
    );
    eq(
      tsMs(updateLegacy.data.schedule.scheduled_end),
      tsMs(`${W[19]}T21:00:00+06:00`),
      "legacy row updated end",
    );
    eq(updateLegacy.data.schedule.status, "assigned", "legacy row remains assigned after edit");

    const cancelLegacy = await api("DELETE", `/hrm/schedules/${legacyW19Id}`, {
      token: adminToken,
    });
    eq(cancelLegacy.status, 200, "legacy assigned row can be cancelled");
    eq(cancelLegacy.data.schedule.status, "cancelled", "legacy row cancelled");

    const editCancelled = await api("PATCH", `/hrm/schedules/${legacyW19Id}`, {
      token: adminToken,
      body: { shift_id: dayShiftId },
    });
    expectError(
      editCancelled,
      400,
      "Only active legacy assigned shifts can be edited.",
      "cancelled legacy row cannot be edited",
    );
    const cancelCancelled = await api("DELETE", `/hrm/schedules/${legacyW19Id}`, {
      token: adminToken,
    });
    expectError(
      cancelCancelled,
      409,
      "Only an active legacy assigned shift can be cancelled.",
      "cancelled legacy row cannot be cancelled twice",
    );

    const exchangeRowRes = await query<{ id: string }>(
      `SELECT id FROM employee_schedules
       WHERE employee_id = $1 AND shift_exchange_request_id IS NOT NULL
       ORDER BY work_date ASC LIMIT 1`,
      [e1.employeeId],
    );
    truthy(exchangeRowRes.rows[0], "existing exchange row from scenario 21");
    const exchangeRowId = exchangeRowRes.rows[0].id;
    const editExchange = await api("PATCH", `/hrm/schedules/${exchangeRowId}`, {
      token: adminToken,
      body: { shift_id: dayShiftId },
    });
    expectError(
      editExchange,
      409,
      "Confirmed exchange schedules are managed by the shift exchange workflow and cannot be edited.",
      "exchange row cannot be edited",
    );
    const cancelExchange = await api("DELETE", `/hrm/schedules/${exchangeRowId}`, {
      token: adminToken,
    });
    expectError(
      cancelExchange,
      409,
      "Confirmed exchange schedules are managed by the shift exchange workflow and cannot be cancelled directly.",
      "exchange row cannot be cancelled",
    );
    const exchangeRowAfter = await fetchScheduleRow(exchangeRowId);
    truthy(
      exchangeRowAfter && !["cancelled", "swapped"].includes(exchangeRowAfter.status),
      "exchange row remains intact after rejected edit/cancel",
    );
  });

  // =========================================================================
  // Scenario 24 — post-day job: boundaries, outcomes, linking, idempotency
  // =========================================================================
  await scenario(24, "Daily post-day job waits for date end, derives worked/attempt/absent outcomes, links attendance, retries overnight shifts and is idempotent", async () => {
    const e1 = ctx.emp.e1;
    const e2 = ctx.emp.e2;

    await ensureCompletedRun(W[9]);

    // W10 has not ended at W10 noon: nothing may be processed yet.
    const earlyCall = await HrmWorkforceService.runDailyScheduleRecordJob(
      dhakaTime(W[10], "12:00"),
    );
    eq(earlyCall.dates_processed, 0, "job does not process a date that has not ended");
    eq(earlyCall.details.length, 0, "no run details for uncompleted date");
    eq(await fetchDailyRun(W[10]), null, "no run row created while date is in progress");
    eq(
      await countSchedulesOnDates(ctx.employeeIds as string[], [W[10]]),
      0,
      "no schedule rows generated while date is in progress",
    );

    // Attendance is recorded independently and never creates schedules.
    const e1In = await HrmWorkforceService.selfClockIn(
      await employeeRecord(e1.employeeId),
      "W10 dynamic clock in",
      empActor(e1),
      dhakaTime(W[10], "08:58"),
    );
    eq(e1In.schedule_id, null, "dynamic clock-in leaves schedule_id null");
    eq(String(e1In.work_date).slice(0, 10), W[10], "W10 dynamic attendance work_date");
    eq(
      (await fetchScheduleRowsForEmployeeDate(e1.employeeId, W[10])).length,
      0,
      "clock-in creates no schedule row",
    );
    const e1Out = await HrmWorkforceService.selfClockOut(
      await employeeRecord(e1.employeeId),
      "W10 dynamic clock out",
      empActor(e1),
      dhakaTime(W[10], "17:02"),
    );
    eq(e1Out.id, e1In.id, "W10 E1 clock-out keeps attendance id");
    eq(tsMs(e1Out.clock_in_at), tsMs(e1In.clock_in_at), "W10 E1 clock-out keeps clock-in timestamp");
    eq(e1Out.status, e1In.status, "W10 E1 clock-out keeps computed attendance status");
    eq(e1Out.note, "W10 dynamic clock out", "W10 E1 clock-out stores new note");
    eq(
      tsMs(e1Out.clock_out_at),
      tsMs(dhakaTime(W[10], "17:02")),
      "W10 E1 clock-out stores exact clock-out timestamp",
    );
    eq(e1Out.schedule_id, null, "dynamic clock-out keeps schedule_id null");
    eq(
      (await fetchScheduleRowsForEmployeeDate(e1.employeeId, W[10])).length,
      0,
      "clock-out creates no schedule row",
    );

    const e2AttRes = await api("POST", "/hrm/attendance", {
      token: adminToken,
      body: {
        employee_id: e2.employeeId,
        work_date: W[10],
        clock_in_at: `${W[10]}T13:00:00+06:00`,
        clock_out_at: `${W[10]}T20:00:00+06:00`,
        note: "W10 early departure",
      },
    });
    eq(e2AttRes.status, 201, "E2 W10 admin attendance created");
    const e2AttBefore = e2AttRes.data.record;
    eq(e2AttBefore.schedule_id, null, "E2 pre-job attendance schedule_id null");

    const x11AttRes = await api("POST", "/hrm/attendance", {
      token: adminToken,
      body: {
        employee_id: x11.employeeId,
        work_date: W[10],
        clock_in_at: `${W[10]}T09:00:00+06:00`,
        status: "absent",
        note: "W10 absent attendance",
      },
    });
    eq(x11AttRes.status, 201, "x11 W10 absent attendance created");
    const x11AttBefore = x11AttRes.data.record;
    eq(x11AttBefore.schedule_id, null, "x11 pre-job attendance schedule_id null");

    const e1AttBefore = await fetchAttendanceForEmployeeDate(e1.employeeId, W[10]);
    truthy(e1AttBefore, "E1 W10 attendance persisted");
    eq(
      await countSchedulesOnDates(ctx.employeeIds as string[], [W[10]]),
      0,
      "attendance alone never creates schedule records",
    );

    // First tick just after Dhaka midnight: complete W10 while overnight x10 is pending.
    const jobRun1 = await HrmWorkforceService.runDailyScheduleRecordJob(
      dhakaTime(W[11], "00:05"),
    );
    registerRunDate(W[10]);
    eq(jobRun1.dates_processed, 1, "post-day job processes only W10");
    eq(jobRun1.details.length, 1, "one run detail for W10");
    eq(jobRun1.details[0].work_date, W[10], "detail work_date W10");
    eq(jobRun1.details[0].status, "processing", "pending overnight shift keeps run processing");
    truthy(jobRun1.details[0].pending >= 1, "at least one pending shift");
    const runW10a = await fetchDailyRun(W[10]);
    truthy(runW10a, "W10 daily run row exists");
    eq(runW10a.status, "processing", "W10 run stored as processing");
    truthy(
      String(runW10a.last_error).includes("Waiting for"),
      "processing run records pending shift message",
    );
    eq(runW10a.completed_at, null, "processing run has no completed_at");

    // Worked outcome (normal shift, clock-out >= required end).
    const e1RowsW10 = await fetchScheduleRowsForEmployeeDate(e1.employeeId, W[10]);
    eq(e1RowsW10.length, 1, "E1 W10 single schedule row");
    const e1RowW10 = e1RowsW10[0];
    eq(e1RowW10.status, "worked", "normal clock-out after end records worked");
    eq(e1RowW10.shift_id, dayShiftId, "E1 W10 snapshot shift day");
    eq(tsMs(e1RowW10.scheduled_start), tsMs(`${W[10]}T09:00:00+06:00`), "E1 W10 start snapshot");
    eq(tsMs(e1RowW10.scheduled_end), tsMs(`${W[10]}T17:00:00+06:00`), "E1 W10 end snapshot");
    eq(num(e1RowW10.break_minutes), 0, "E1 W10 break snapshot");
    eq(e1RowW10.crosses_midnight, false, "E1 W10 crosses snapshot");
    eq(e1RowW10.created_by, null, "job-created schedule has created_by null");
    eq(e1RowW10.shift_exchange_request_id, null, "job-created schedule has no exchange link");
    const e1AttAfter = await fetchAttendanceForEmployeeDate(e1.employeeId, W[10]);
    assertAttendanceCoreUnchanged(e1AttBefore, e1AttAfter, "E1 W10 attendance after job");
    eq(e1AttAfter.schedule_id, e1RowW10.id, "job links E1 attendance to created schedule");

    // Attempt outcome (normal shift, early clock-out).
    const e2RowsW10 = await fetchScheduleRowsForEmployeeDate(e2.employeeId, W[10]);
    eq(e2RowsW10.length, 1, "E2 W10 single schedule row");
    const e2RowW10 = e2RowsW10[0];
    eq(e2RowW10.status, "attempt", "early clock-out records attempt");
    eq(e2RowW10.shift_id, eveningShiftId, "E2 W10 snapshot shift evening");
    eq(tsMs(e2RowW10.scheduled_start), tsMs(`${W[10]}T13:00:00+06:00`), "E2 W10 start snapshot");
    eq(tsMs(e2RowW10.scheduled_end), tsMs(`${W[10]}T21:00:00+06:00`), "E2 W10 end snapshot");
    const e2AttAfter = await fetchAttendanceForEmployeeDate(e2.employeeId, W[10]);
    assertAttendanceCoreUnchanged(e2AttBefore, e2AttAfter, "E2 W10 attendance after job");
    eq(e2AttAfter.schedule_id, e2RowW10.id, "job links E2 attendance to created schedule");

    // Absent outcome from admin attendance status absent.
    const x11RowsW10 = await fetchScheduleRowsForEmployeeDate(x11.employeeId, W[10]);
    eq(x11RowsW10.length, 1, "x11 W10 single schedule row");
    const x11RowW10 = x11RowsW10[0];
    eq(x11RowW10.status, "absent", "admin absent attendance records absent schedule");
    eq(x11RowW10.created_by, null, "x11 W10 snapshot created_by null");
    const x11AttAfter = await fetchAttendanceForEmployeeDate(x11.employeeId, W[10]);
    assertAttendanceCoreUnchanged(x11AttBefore, x11AttAfter, "x11 W10 attendance after job");
    eq(x11AttAfter.schedule_id, x11RowW10.id, "job links x11 attendance to created schedule");

    // Off days, termination range, pre-joining range and pending overnight.
    eq(
      (await fetchScheduleRowsForEmployeeDate(x10.employeeId, W[10])).length,
      0,
      "pending overnight employee has no row yet",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(x6.employeeId, W[10])).length,
      0,
      "weekly-off employee gets no schedule record",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(x5.employeeId, W[10])).length,
      0,
      "x5 non-working day gets no schedule record",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(x9.employeeId, W[10])).length,
      0,
      "x9 non-working day gets no schedule record",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(x7.employeeId, W[10])).length,
      0,
      "post-termination employee gets no schedule record",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(x8.employeeId, W[10])).length,
      0,
      "terminated employee gets no schedule record",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(x13.employeeId, W[10])).length,
      0,
      "pre-joining employee gets no schedule record",
    );

    // DB-level partial unique index blocks duplicate active records.
    let dupCode = "";
    let dupConstraint = "";
    try {
      await seedLegacyScheduleWithStatus(e1.employeeId, dayShiftId, W[10], "09:00", "17:00", "assigned");
    } catch (err: any) {
      dupCode = String(err?.code ?? "");
      dupConstraint = String(err?.constraint ?? "");
    }
    eq(dupCode, "23505", "unique partial index rejects duplicate active schedule row");
    truthy(
      dupConstraint.includes("uq_employee_schedules_record_date"),
      `duplicate constraint expected uq_employee_schedules_record_date, got ${dupConstraint}`,
    );

    // Retry while overnight shift is still running: no duplication/mutation.
    const jobRun2 = await HrmWorkforceService.runDailyScheduleRecordJob(
      dhakaTime(W[11], "00:10"),
    );
    eq(jobRun2.dates_processed, 1, "pending run is retried on next tick");
    eq(jobRun2.records_created, 0, "pending retry creates no duplicate records");
    eq(jobRun2.records_updated, 0, "finalized rows are not mutated during pending retry");
    eq((await fetchDailyRun(W[10])).status, "processing", "run remains processing while pending");
    eq(
      (await fetchScheduleRowsForEmployeeDate(e1.employeeId, W[10])).length,
      1,
      "E1 row still single after pending retry",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(e2.employeeId, W[10])).length,
      1,
      "E2 row still single after pending retry",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(x11.employeeId, W[10])).length,
      1,
      "x11 row still single after pending retry",
    );

    // Retry after overnight end: x10 finalized and run completes.
    const jobRun3 = await HrmWorkforceService.runDailyScheduleRecordJob(
      dhakaTime(W[11], "01:05"),
    );
    eq(jobRun3.dates_processed, 1, "overnight retry processes W10");
    eq(jobRun3.details[0].status, "completed", "run completes once overnight shift ends");
    eq(jobRun3.details[0].pending, 0, "no pending shifts remain");
    const runW10b = await fetchDailyRun(W[10]);
    eq(runW10b.status, "completed", "W10 run stored completed");
    truthy(runW10b.completed_at, "completed run has completed_at");
    eq(runW10b.last_error, null, "completed run clears last_error");
    const x10RowsW10 = await fetchScheduleRowsForEmployeeDate(x10.employeeId, W[10]);
    eq(x10RowsW10.length, 1, "overnight employee row created after end");
    const x10RowW10 = x10RowsW10[0];
    eq(x10RowW10.status, "absent", "no attendance overnight shift records absent");
    eq(x10RowW10.shift_id, overnightShiftId, "x10 W10 snapshot overnight shift");
    eq(tsMs(x10RowW10.scheduled_start), tsMs(`${W[10]}T22:00:00+06:00`), "x10 W10 start");
    eq(tsMs(x10RowW10.scheduled_end), tsMs(`${W[11]}T01:00:00+06:00`), "x10 W10 end");
    eq(num(x10RowW10.break_minutes), 30, "overnight snapshot break stored");
    eq(x10RowW10.crosses_midnight, true, "overnight snapshot crosses stored");
    eq(x10RowW10.created_by, null, "overnight generated row created_by null");
    eq(
      (await fetchScheduleRowsForEmployeeDate(e1.employeeId, W[10])).length,
      1,
      "E1 row unchanged after overnight completion",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(e1.employeeId, W[10]))[0].status,
      "worked",
      "E1 recorded status unchanged after retry",
    );

    // Forced failed-run reprocessing: recovery never duplicates or overwrites.
    await insertDailyRun(W[10], "failed", 3, "simulated failure after partial processing");
    const jobRun4 = await HrmWorkforceService.runDailyScheduleRecordJob(
      dhakaTime(W[11], "01:10"),
    );
    eq(jobRun4.dates_processed, 1, "failed run date is retried");
    eq(jobRun4.records_created, 0, "forced reprocessing creates no duplicate records");
    eq(jobRun4.records_updated, 0, "forced reprocessing does not mutate finalized rows");
    eq((await fetchDailyRun(W[10])).status, "completed", "failed run recovers to completed");
    const countsW10 = await Promise.all(
      [e1, e2, x11, x10].map(async (emp) => {
        const rows = await fetchScheduleRowsForEmployeeDate(emp.employeeId, W[10]);
        return rows.length;
      }),
    );
    eq(countsW10.join(","), "1,1,1,1", "exactly one schedule row per employee on W10");
    const e1AttFinal = await fetchAttendanceForEmployeeDate(e1.employeeId, W[10]);
    assertAttendanceCoreUnchanged(e1AttBefore, e1AttFinal, "E1 W10 attendance after reprocess");
    eq(e1AttFinal.schedule_id, e1RowW10.id, "E1 attendance link preserved after reprocess");
    const e2AttFinal = await fetchAttendanceForEmployeeDate(e2.employeeId, W[10]);
    assertAttendanceCoreUnchanged(e2AttBefore, e2AttFinal, "E2 W10 attendance after reprocess");
    eq(e2AttFinal.schedule_id, e2RowW10.id, "E2 attendance link preserved after reprocess");
    const x11AttFinal = await fetchAttendanceForEmployeeDate(x11.employeeId, W[10]);
    assertAttendanceCoreUnchanged(x11AttBefore, x11AttFinal, "x11 W10 attendance after reprocess");
    eq(x11AttFinal.schedule_id, x11RowW10.id, "x11 attendance link preserved after reprocess");
  });

  // =========================================================================
  // Scenario 25 — suppression rules, leave/holiday and failed-run recovery
  // =========================================================================
  await scenario(25, "Daily job skips holidays, approved full-day leave and cancelled/swapped rows, preserves finalized legacy rows, and recovers failed runs", async () => {
    const e1 = ctx.emp.e1;
    const e2 = ctx.emp.e2;

    await ensureCompletedRun(W[9]);
    await ensureCompletedRun(W[10]);

    // W11: cancelled/swapped exceptions, leave day, finalized legacy row.
    const x6CancelledW11 = await seedLegacyScheduleWithStatus(
      x6.employeeId,
      dayShiftId,
      W[11],
      "09:00",
      "17:00",
      "cancelled",
    );
    const x11SwappedW11 = await seedLegacyScheduleWithStatus(
      x11.employeeId,
      dayShiftId,
      W[11],
      "09:00",
      "17:00",
      "swapped",
    );
    await applyAndApproveLeave(
      adminToken,
      e2.token,
      unpaidType.id,
      W[11],
      "E2E daily job leave W11",
    );
    const e2LeaveAttW11 = await fetchAttendanceForEmployeeDate(e2.employeeId, W[11]);
    truthy(e2LeaveAttW11 && e2LeaveAttW11.status === "absent", "leave sync records absent attendance W11");
    eq(e2LeaveAttW11.clock_out_at, null, "leave attendance has no clock-out");

    const x12CompletedW11 = await seedLegacyScheduleWithStatus(
      x12.employeeId,
      dayShiftId,
      W[11],
      "09:00",
      "17:00",
      "completed",
    );
    const x12CompletedBefore = await fetchScheduleRow(x12CompletedW11);
    const x12AttResW11 = await api("POST", "/hrm/attendance", {
      token: adminToken,
      body: {
        employee_id: x12.employeeId,
        work_date: W[11],
        clock_in_at: `${W[11]}T09:00:00+06:00`,
        clock_out_at: `${W[11]}T17:05:00+06:00`,
        note: "legacy completed row attendance",
      },
    });
    eq(x12AttResW11.status, 201, "x12 W11 attendance created");
    const x12AttBeforeW11 = x12AttResW11.data.record;
    eq(x12AttBeforeW11.schedule_id, x12CompletedW11, "x12 attendance points to legacy completed row");

    const jobW11 = await HrmWorkforceService.runDailyScheduleRecordJob(
      dhakaTime(W[12], "01:05"),
    );
    registerRunDate(W[11]);
    eq(jobW11.dates_processed, 1, "post-day job processes W11");
    eq(jobW11.details[0].work_date, W[11], "W11 detail date");
    eq(jobW11.details[0].status, "completed", "W11 run completed");

    const e1RowsW11 = await fetchScheduleRowsForEmployeeDate(e1.employeeId, W[11]);
    eq(e1RowsW11.length, 1, "E1 W11 schedule row created");
    eq(e1RowsW11[0].status, "absent", "no-show working day records absent");
    eq(e1RowsW11[0].created_by, null, "absent generated row created_by null");
    eq(e1RowsW11[0].shift_id, dayShiftId, "E1 W11 snapshot day shift");
    eq(tsMs(e1RowsW11[0].scheduled_start), tsMs(`${W[11]}T09:00:00+06:00`), "E1 W11 start");
    eq(tsMs(e1RowsW11[0].scheduled_end), tsMs(`${W[11]}T17:00:00+06:00`), "E1 W11 end");
    eq(num(e1RowsW11[0].break_minutes), 0, "E1 W11 break snapshot");
    eq(e1RowsW11[0].crosses_midnight, false, "E1 W11 crosses snapshot");

    eq(
      (await fetchScheduleRowsForEmployeeDate(e2.employeeId, W[11])).length,
      0,
      "approved full-day leave produces no schedule record",
    );
    const e2LeaveAttAfterW11 = await fetchAttendanceForEmployeeDate(e2.employeeId, W[11]);
    assertAttendanceCoreUnchanged(e2LeaveAttW11, e2LeaveAttAfterW11, "E2 W11 leave attendance preserved");
    eq(e2LeaveAttAfterW11.schedule_id, null, "leave attendance remains unlinked without schedule row");

    const x6RowsW11 = await fetchScheduleRowsForEmployeeDate(x6.employeeId, W[11]);
    eq(x6RowsW11.length, 1, "cancelled legacy row suppresses generated schedule");
    eq(x6RowsW11[0].id, x6CancelledW11, "x6 W11 row is the legacy cancelled row");
    eq(x6RowsW11[0].status, "cancelled", "x6 W11 cancelled status unchanged");

    const x11RowsW11 = await fetchScheduleRowsForEmployeeDate(x11.employeeId, W[11]);
    eq(x11RowsW11.length, 1, "swapped legacy row suppresses generated schedule");
    eq(x11RowsW11[0].id, x11SwappedW11, "x11 W11 row is the legacy swapped row");
    eq(x11RowsW11[0].status, "swapped", "x11 W11 swapped status unchanged");

    const x12RowsW11 = await fetchScheduleRowsForEmployeeDate(x12.employeeId, W[11]);
    eq(x12RowsW11.length, 1, "finalized completed row keeps single legacy row");
    eq(x12RowsW11[0].id, x12CompletedW11, "x12 W11 row is legacy completed row");
    eq(x12RowsW11[0].status, "completed", "completed legacy status unchanged");
    const x12CompletedAfter = await fetchScheduleRow(x12CompletedW11);
    eq(
      tsMs(x12CompletedAfter.scheduled_start),
      tsMs(x12CompletedBefore.scheduled_start),
      "completed row start not mutated",
    );
    eq(
      tsMs(x12CompletedAfter.scheduled_end),
      tsMs(x12CompletedBefore.scheduled_end),
      "completed row end not mutated",
    );
    eq(
      tsMs(x12CompletedAfter.updated_at),
      tsMs(x12CompletedBefore.updated_at),
      "completed row updated_at not mutated",
    );
    const x12AttAfterW11 = await fetchAttendanceForEmployeeDate(x12.employeeId, W[11]);
    assertAttendanceCoreUnchanged(x12AttBeforeW11, x12AttAfterW11, "x12 W11 attendance preserved");
    eq(x12AttAfterW11.schedule_id, x12AttBeforeW11.schedule_id, "x12 attendance link unchanged");

    const x10RowsW11 = await fetchScheduleRowsForEmployeeDate(x10.employeeId, W[11]);
    eq(x10RowsW11.length, 1, "x10 W11 overnight row created after end");
    eq(x10RowsW11[0].status, "absent", "x10 W11 absent");
    eq(x10RowsW11[0].shift_id, overnightShiftId, "x10 W11 overnight shift");
    eq(tsMs(x10RowsW11[0].scheduled_end), tsMs(`${W[12]}T01:00:00+06:00`), "x10 W11 overnight end");
    eq(num(x10RowsW11[0].break_minutes), 30, "x10 W11 break snapshot");
    eq(x10RowsW11[0].crosses_midnight, true, "x10 W11 crosses snapshot");

    eq(
      (await fetchScheduleRowsForEmployeeDate(x13.employeeId, W[11])).length,
      0,
      "pre-joining date W11 produces no schedule record",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(x5.employeeId, W[11])).length,
      0,
      "x5 off W11 produces no record",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(x9.employeeId, W[11])).length,
      0,
      "x9 off W11 produces no record",
    );

    // W12 holiday + simulated failed run recovery.
    const holidayW12 = await api("POST", "/hrm/holidays", {
      token: adminToken,
      body: { holiday_date: W[12], name: `E2E Job Holiday ${RUN_ID}`, is_paid: true },
    });
    eq(holidayW12.status, 201, "create W12 holiday");
    await insertDailyRun(W[12], "failed", 1, "E2E simulated job failure");
    registerRunDate(W[12]);

    const jobW12 = await HrmWorkforceService.runDailyScheduleRecordJob(
      dhakaTime(W[13], "01:05"),
    );
    eq(jobW12.dates_processed, 1, "failed W12 run retried after date end");
    eq(jobW12.details[0].work_date, W[12], "W12 detail date");
    eq(jobW12.details[0].status, "completed", "failed W12 run recovered to completed");
    const runW12 = await fetchDailyRun(W[12]);
    eq(runW12.status, "completed", "W12 run completed");
    eq(num(runW12.attempts), 2, "failed run attempts incremented on retry");
    eq(runW12.last_error, null, "recovered run clears last_error");
    truthy(runW12.completed_at, "recovered run sets completed_at");
    eq(
      await countSchedulesOnDates(ctx.employeeIds as string[], [W[12]]),
      0,
      "holiday creates no schedule records for any employee",
    );

    // Current date W13 must not be processed at W13 01:05.
    eq(await fetchDailyRun(W[13]), null, "current date W13 has no daily run yet");
    eq(
      await countSchedulesOnDates(ctx.employeeIds as string[], [W[13]]),
      0,
      "current date W13 has no recorded schedules yet",
    );

    const e2LeaveAttFinal = await fetchAttendanceForEmployeeDate(e2.employeeId, W[11]);
    assertAttendanceCoreUnchanged(e2LeaveAttW11, e2LeaveAttFinal, "E2 leave attendance preserved after holiday run");
            const x12AttFinalW11 = await fetchAttendanceForEmployeeDate(x12.employeeId, W[11]);
    assertAttendanceCoreUnchanged(x12AttBeforeW11, x12AttFinalW11, "x12 attendance preserved after holiday run");
  });

  // =========================================================================
  // Scenario 26 — immutability, explicit rows, gaps, exchange & special day
  // =========================================================================
  await scenario(26, "Config changes never mutate recorded rows; legacy explicit timings, gap recovery, exchanged-row outcomes and special working days are recorded correctly", async () => {
    const e1 = ctx.emp.e1;
    const e2 = ctx.emp.e2;
    const e3 = ctx.emp.e3;

    await ensureCompletedRun(W[12]);

    // Switch E1's recurring config after W10/W11 rows are already recorded.
    await setEmployeeWorkConfig(
      adminToken,
      e1.employeeId,
      { assigned_shift_id: eveningShiftId, working_days: allWeekdays },
      "E1 recurring pattern switched to evening",
    );
    const e1W10AfterConfig = await fetchScheduleRowsForEmployeeDate(e1.employeeId, W[10]);
    eq(e1W10AfterConfig.length, 1, "E1 W10 still one recorded row");
    eq(e1W10AfterConfig[0].shift_id, dayShiftId, "old W10 row keeps original day shift");
    eq(
      tsMs(e1W10AfterConfig[0].scheduled_start),
      tsMs(`${W[10]}T09:00:00+06:00`),
      "old W10 row start immutable after config change",
    );
    eq(
      tsMs(e1W10AfterConfig[0].scheduled_end),
      tsMs(`${W[10]}T17:00:00+06:00`),
      "old W10 row end immutable after config change",
    );
    eq(e1W10AfterConfig[0].status, "worked", "old W10 row status unchanged after config change");
    const e1W11AfterConfig = await fetchScheduleRowsForEmployeeDate(e1.employeeId, W[11]);
    eq(e1W11AfterConfig.length, 1, "E1 W11 still one recorded row");
    eq(e1W11AfterConfig[0].shift_id, dayShiftId, "old W11 row keeps original day shift");
    eq(
      tsMs(e1W11AfterConfig[0].scheduled_end),
      tsMs(`${W[11]}T17:00:00+06:00`),
      "old W11 row end immutable after config change",
    );

    // W13: E1 evening attendance, x12 incomplete clock-in, x11 explicit legacy timing.
    const e1AttW13Res = await api("POST", "/hrm/attendance", {
      token: adminToken,
      body: {
        employee_id: e1.employeeId,
        work_date: W[13],
        clock_in_at: `${W[13]}T13:00:00+06:00`,
        clock_out_at: `${W[13]}T21:05:00+06:00`,
        note: "W13 new evening config",
      },
    });
    eq(e1AttW13Res.status, 201, "E1 W13 attendance under new evening config");
    const e1AttBeforeW13 = e1AttW13Res.data.record;
    eq(e1AttBeforeW13.schedule_id, null, "E1 W13 attendance initially unlinked");
    eq(
      (await fetchScheduleRowsForEmployeeDate(e1.employeeId, W[13])).length,
      0,
      "E1 W13 attendance creates no schedule row",
    );

    const x12AttW13Res = await api("POST", "/hrm/attendance", {
      token: adminToken,
      body: {
        employee_id: x12.employeeId,
        work_date: W[13],
        clock_in_at: `${W[13]}T09:00:00+06:00`,
        note: "W13 open clock-in",
      },
    });
    eq(x12AttW13Res.status, 201, "x12 W13 open attendance created");
    const x12AttBeforeW13 = x12AttW13Res.data.record;
    eq(x12AttBeforeW13.schedule_id, null, "x12 W13 attendance initially unlinked");

    const x11AttW13Res = await api("POST", "/hrm/attendance", {
      token: adminToken,
      body: {
        employee_id: x11.employeeId,
        work_date: W[13],
        clock_in_at: `${W[13]}T10:00:00+06:00`,
        clock_out_at: `${W[13]}T17:30:00+06:00`,
        note: "W13 explicit timing test",
      },
    });
    eq(x11AttW13Res.status, 201, "x11 W13 attendance created before explicit row");
    const x11AttBeforeW13 = x11AttW13Res.data.record;
    eq(x11AttBeforeW13.schedule_id, null, "x11 W13 attendance initially unlinked");
    const x11LegacyW13 = await seedLegacyScheduleWithStatus(
      x11.employeeId,
      dayShiftId,
      W[13],
      "10:00",
      "18:00",
      "assigned",
    );

    const jobW13 = await HrmWorkforceService.runDailyScheduleRecordJob(
      dhakaTime(W[14], "01:05"),
    );
    registerRunDate(W[13]);
    eq(jobW13.dates_processed, 1, "post-day job processes W13");
    eq(jobW13.details[0].work_date, W[13], "W13 detail date");
    eq(jobW13.details[0].status, "completed", "W13 run completed");

    const e1RowsW13 = await fetchScheduleRowsForEmployeeDate(e1.employeeId, W[13]);
    eq(e1RowsW13.length, 1, "E1 W13 single row");
    const e1RowW13 = e1RowsW13[0];
    eq(e1RowW13.status, "worked", "E1 W13 evening clock-out records worked");
    eq(e1RowW13.shift_id, eveningShiftId, "E1 W13 uses new evening shift");
    eq(tsMs(e1RowW13.scheduled_start), tsMs(`${W[13]}T13:00:00+06:00`), "E1 W13 evening start");
    eq(tsMs(e1RowW13.scheduled_end), tsMs(`${W[13]}T21:00:00+06:00`), "E1 W13 evening end");
    eq(e1RowW13.created_by, null, "E1 W13 generated created_by null");
    const e1AttAfterW13 = await fetchAttendanceForEmployeeDate(e1.employeeId, W[13]);
    assertAttendanceCoreUnchanged(e1AttBeforeW13, e1AttAfterW13, "E1 W13 attendance after job");
    eq(e1AttAfterW13.schedule_id, e1RowW13.id, "E1 W13 attendance linked to row");

    const x12RowsW13 = await fetchScheduleRowsForEmployeeDate(x12.employeeId, W[13]);
    eq(x12RowsW13.length, 1, "x12 W13 single generated row");
    const x12RowW13 = x12RowsW13[0];
    eq(x12RowW13.status, "attempt", "clocked-in without clock-out records attempt");
    eq(x12RowW13.shift_id, dayShiftId, "x12 W13 day shift");
    eq(x12RowW13.created_by, null, "x12 W13 created_by null");
    const x12AttAfterW13 = await fetchAttendanceForEmployeeDate(x12.employeeId, W[13]);
    assertAttendanceCoreUnchanged(x12AttBeforeW13, x12AttAfterW13, "x12 W13 attendance after job");
    eq(x12AttAfterW13.schedule_id, x12RowW13.id, "x12 W13 attendance linked to row");

    const x11RowsW13 = await fetchScheduleRowsForEmployeeDate(x11.employeeId, W[13]);
    eq(x11RowsW13.length, 1, "x11 W13 single legacy row");
    const x11RowW13 = x11RowsW13[0];
    eq(x11RowW13.id, x11LegacyW13, "x11 W13 row is seeded legacy row");
    eq(x11RowW13.status, "attempt", "legacy explicit row uses stored 18:00 end -> attempt");
    eq(x11RowW13.shift_id, dayShiftId, "x11 W13 legacy shift unchanged");
    eq(
      tsMs(x11RowW13.scheduled_start),
      tsMs(`${W[13]}T10:00:00+06:00`),
      "legacy row stored start kept",
    );
    eq(
      tsMs(x11RowW13.scheduled_end),
      tsMs(`${W[13]}T18:00:00+06:00`),
      "legacy row stored end kept",
    );
    const x11AttAfterW13 = await fetchAttendanceForEmployeeDate(x11.employeeId, W[13]);
    assertAttendanceCoreUnchanged(x11AttBeforeW13, x11AttAfterW13, "x11 W13 attendance after job");
    eq(x11AttAfterW13.schedule_id, x11LegacyW13, "job links x11 attendance to legacy explicit row");

    const x6RowsW13 = await fetchScheduleRowsForEmployeeDate(x6.employeeId, W[13]);
    eq(x6RowsW13.length, 1, "x6 W13 generated row");
    eq(x6RowsW13[0].status, "absent", "x6 W13 no-show absent");
    const e2RowsW13 = await fetchScheduleRowsForEmployeeDate(e2.employeeId, W[13]);
    eq(e2RowsW13.length, 1, "E2 W13 generated row");
    eq(e2RowsW13[0].status, "absent", "E2 W13 no-show absent");
    eq(
      (await fetchScheduleRowsForEmployeeDate(x5.employeeId, W[13])).length,
      0,
      "x5 off W13 produces no row",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(x9.employeeId, W[13])).length,
      0,
      "x9 off W13 produces no row",
    );
    const x13RowsW13 = await fetchScheduleRowsForEmployeeDate(x13.employeeId, W[13]);
    eq(x13RowsW13.length, 1, "employee joined W13 gets schedule record on joining date");
    eq(x13RowsW13[0].status, "absent", "x13 W13 no-show absent");
    eq(
      (await fetchScheduleRowsForEmployeeDate(x7.employeeId, W[13])).length,
      0,
      "x7 outside employment range produces no W13 row",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(x8.employeeId, W[13])).length,
      0,
      "x8 terminated produces no W13 row",
    );
    const x10RowsW13 = await fetchScheduleRowsForEmployeeDate(x10.employeeId, W[13]);
    eq(x10RowsW13.length, 1, "x10 W13 overnight row exists");
    eq(x10RowsW13[0].status, "absent", "x10 W13 absent");
    eq(x10RowsW13[0].shift_id, overnightShiftId, "x10 W13 overnight shift");
    eq(
      tsMs(x10RowsW13[0].scheduled_end),
      tsMs(`${W[14]}T01:00:00+06:00`),
      "x10 W13 overnight end",
    );
    eq(num(x10RowsW13[0].break_minutes), 30, "x10 W13 break snapshot");
    eq(x10RowsW13[0].crosses_midnight, true, "x10 W13 crosses snapshot");

    // Gap recovery: W14 and W15 have no run rows yet; jumping to W16 01:05 processes both.
    const jobGap = await HrmWorkforceService.runDailyScheduleRecordJob(
      dhakaTime(W[16], "01:05"),
    );
    registerRunDate(W[14]);
    registerRunDate(W[15]);
    eq(jobGap.dates_processed, 2, "gap dates W14 and W15 processed together");
    eq(
      jobGap.details.map((d) => d.work_date).join(","),
      `${W[14]},${W[15]}`,
      "gap details ordered W14,W15",
    );
    truthy(
      jobGap.details.every((d) => d.status === "completed"),
      "gap date runs complete",
    );

    const x9RowsW14 = await fetchScheduleRowsForEmployeeDate(x9.employeeId, W[14]);
    eq(x9RowsW14.length, 1, "x9 works W14 (weekday W0)");
    eq(x9RowsW14[0].status, "absent", "x9 W14 absent");
    eq(x9RowsW14[0].shift_id, dayShiftId, "x9 W14 uses assigned day shift");
    eq(
      (await fetchScheduleRowsForEmployeeDate(x9.employeeId, W[15])).length,
      0,
      "x9 off W15 produces no row",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(x5.employeeId, W[14])).length,
      0,
      "x5 off W14 produces no row",
    );
    eq(
      (await fetchScheduleRowsForEmployeeDate(x5.employeeId, W[15])).length,
      0,
      "x5 off W15 produces no row",
    );
    for (const date of [W[14], W[15]]) {
      const x10Rows = await fetchScheduleRowsForEmployeeDate(x10.employeeId, date);
      eq(x10Rows.length, 1, `x10 has one row on ${date}`);
      eq(x10Rows[0].status, "absent", `x10 absent on ${date}`);
    }
    const e1RowsW14 = await fetchScheduleRowsForEmployeeDate(e1.employeeId, W[14]);
    eq(e1RowsW14.length, 1, "E1 W14 row exists");
    eq(e1RowsW14[0].shift_id, eveningShiftId, "E1 W14 follows updated evening config");
    eq(e1RowsW14[0].status, "absent", "E1 W14 absent");

    // W16 exchange x6 <-> E2: pre-existing attendance links to exchange row, partial clock-in -> attempt.
    const x6AttW16Res = await api("POST", "/hrm/attendance", {
      token: adminToken,
      body: {
        employee_id: x6.employeeId,
        work_date: W[16],
        clock_in_at: `${W[16]}T12:50:00+06:00`,
        clock_out_at: `${W[16]}T21:10:00+06:00`,
        note: "W16 pre-exchange attendance",
      },
    });
    eq(x6AttW16Res.status, 201, "x6 W16 attendance created before exchange");
    const x6AttW16Before = x6AttW16Res.data.record;
    eq(x6AttW16Before.schedule_id, null, "x6 W16 pre-exchange attendance unlinked");
    eq(
      (await fetchScheduleRowsForEmployeeDate(x6.employeeId, W[16])).length,
      0,
      "x6 W16 has no schedule row before exchange",
    );

    const reqW16 = await api("POST", "/hrm/me/shift-exchanges", {
      token: x6.token,
      body: {
        work_date: W[16],
        target_employee_id: e2.employeeId,
        requester_note: "W16 daily-job exchange",
      },
    });
    eq(reqW16.status, 201, "x6 creates W16 exchange request");
    const reqW16Id = reqW16.data.request.id as string;
    eq(reqW16.data.request.status, "pending_target", "W16 request pending_target");
    const targetTokenW16 = await notificationToken(e2.token, "hrm_shift_exchange_requested");
    const acceptW16 = await api("POST", `/hrm/shift-tokens/${targetTokenW16}/respond`, {
      token: e2.token,
      body: { action: "accept", note: "accept W16" },
    });
    eq(acceptW16.status, 200, "W16 target accepts");
    eq(acceptW16.data.request.status, "pending_approval", "W16 pending_approval");
    const approverTokenW16 = await notificationToken(
      e3.token,
      "hrm_shift_exchange_pending_approval",
    );
    const approveW16 = await api("POST", `/hrm/shift-tokens/${approverTokenW16}/respond`, {
      token: e3.token,
      body: { action: "approve", note: "approve W16" },
    });
    eq(approveW16.status, 200, "W16 approver approves");
    eq(approveW16.data.request.status, "approved", "W16 request approved");
    const rowsW16Ex = await query<any>(
      `SELECT * FROM employee_schedules
       WHERE shift_exchange_request_id = $1 AND work_date = $2::date`,
      [reqW16Id, W[16]],
    );
    eq(rowsW16Ex.rows.length, 2, "W16 approval creates exactly two exchange rows");
    const x6ExW16 = rowsW16Ex.rows.find((r) => r.employee_id === x6.employeeId);
    const e2ExW16 = rowsW16Ex.rows.find((r) => r.employee_id === e2.employeeId);
    truthy(x6ExW16 && e2ExW16, "W16 exchange rows exist for both employees");
    eq(x6ExW16.shift_id, eveningShiftId, "x6 W16 exchange row uses E2 evening shift");
    eq(e2ExW16.shift_id, dayShiftId, "E2 W16 exchange row uses x6 day shift");
    eq(x6ExW16.status, "assigned", "x6 W16 exchange row assigned");
    eq(e2ExW16.status, "assigned", "E2 W16 exchange row assigned");

    const e2AttW16Res = await api("POST", "/hrm/attendance", {
      token: adminToken,
      body: {
        employee_id: e2.employeeId,
        work_date: W[16],
        clock_in_at: `${W[16]}T08:55:00+06:00`,
        note: "W16 partial attendance",
      },
    });
    eq(e2AttW16Res.status, 201, "E2 W16 partial attendance created");
    const e2AttW16Before = e2AttW16Res.data.record;
    eq(e2AttW16Before.schedule_id, e2ExW16.id, "E2 partial attendance linked to exchange row on create");
    eq(
      (await fetchScheduleRow(e2ExW16.id)).status,
      "assigned",
      "partial clock-in keeps exchange row assigned until day closes",
    );

    const x6AttBeforeJobW16 = await fetchAttendanceForEmployeeDate(x6.employeeId, W[16]);
    eq(x6AttBeforeJobW16.schedule_id, null, "x6 W16 attendance still unlinked before job");

    const jobW16 = await HrmWorkforceService.runDailyScheduleRecordJob(
      dhakaTime(W[17], "01:05"),
    );
    registerRunDate(W[16]);
    eq(jobW16.dates_processed, 1, "post-day job processes W16");
    eq(jobW16.details[0].work_date, W[16], "W16 detail date");
    eq(jobW16.details[0].status, "completed", "W16 run completed");

    const x6RowsW16 = await fetchScheduleRowsForEmployeeDate(x6.employeeId, W[16]);
    eq(x6RowsW16.length, 1, "x6 W16 has only its exchange row");
    eq(x6RowsW16[0].id, x6ExW16.id, "x6 W16 row remains exchange row");
    eq(x6RowsW16[0].status, "worked", "exchange row clock-out >= end records worked");
    eq(tsMs(x6RowsW16[0].scheduled_start), tsMs(`${W[16]}T13:00:00+06:00`), "x6 exchange start");
    eq(tsMs(x6RowsW16[0].scheduled_end), tsMs(`${W[16]}T21:00:00+06:00`), "x6 exchange end");
    eq(num(x6RowsW16[0].break_minutes), 0, "x6 exchange break snapshot");
    eq(x6RowsW16[0].crosses_midnight, false, "x6 exchange crosses snapshot");
    const x6AttW16After = await fetchAttendanceForEmployeeDate(x6.employeeId, W[16]);
    assertAttendanceCoreUnchanged(x6AttW16Before, x6AttW16After, "x6 W16 attendance after job");
    eq(x6AttW16After.schedule_id, x6ExW16.id, "job links x6 W16 attendance to exchange row");

    const e2RowsW16 = await fetchScheduleRowsForEmployeeDate(e2.employeeId, W[16]);
    eq(e2RowsW16.length, 1, "E2 W16 has only its exchange row");
    eq(e2RowsW16[0].id, e2ExW16.id, "E2 W16 row remains exchange row");
    eq(e2RowsW16[0].status, "attempt", "exchange row clocked-in without clock-out records attempt");
    const e2AttW16After = await fetchAttendanceForEmployeeDate(e2.employeeId, W[16]);
    assertAttendanceCoreUnchanged(e2AttW16Before, e2AttW16After, "E2 W16 attendance after job");
    eq(e2AttW16After.schedule_id, e2ExW16.id, "E2 attendance remains linked to exchange row");

    const totalW16Rows = await query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM employee_schedules
       WHERE employee_id = ANY($1::uuid[]) AND work_date = $2::date`,
      [[x6.employeeId, e2.employeeId], W[16]],
    );
    eq(totalW16Rows.rows[0].count, 2, "exchange jobs create no extra schedule rows on W16");

    const x5RowsW16 = await fetchScheduleRowsForEmployeeDate(x5.employeeId, W[16]);
    eq(x5RowsW16.length, 1, "x5 works W16 (weekday W9)");
    eq(x5RowsW16[0].status, "absent", "x5 W16 absent");
    eq(x5RowsW16[0].shift_id, nonOverlapShiftId, "x5 W16 non-overlap shift");
    eq(tsMs(x5RowsW16[0].scheduled_start), tsMs(`${W[16]}T18:00:00+06:00`), "x5 W16 start");
    eq(tsMs(x5RowsW16[0].scheduled_end), tsMs(`${W[16]}T22:00:00+06:00`), "x5 W16 end");
    eq(num(x5RowsW16[0].break_minutes), 0, "x5 W16 break snapshot");
    eq(x5RowsW16[0].crosses_midnight, false, "x5 W16 crosses snapshot");
    const x9RowsW16 = await fetchScheduleRowsForEmployeeDate(x9.employeeId, W[16]);
    eq(x9RowsW16.length, 1, "x9 works W16");
    eq(x9RowsW16[0].status, "absent", "x9 W16 absent");
    eq(x9RowsW16[0].shift_id, dayShiftId, "x9 W16 day shift");

    // W17 special working day overrides x6 weekly off; exchange rows with no attendance become absent.
    const specialW17 = await api("POST", "/hrm/special-working-days", {
      token: adminToken,
      body: {
        work_date: W[17],
        name: `E2E Special Working Day ${RUN_ID}`,
        note: "W17 special working day",
      },
    });
    eq(specialW17.status, 201, "create W17 special working day");

    const reqW17 = await api("POST", "/hrm/me/shift-exchanges", {
      token: x6.token,
      body: {
        work_date: W[17],
        target_employee_id: e2.employeeId,
        requester_note: "W17 special-day exchange",
      },
    });
    eq(reqW17.status, 201, "special working day allows x6 exchange on normally off weekday");
    const reqW17Id = reqW17.data.request.id as string;
    eq(String(reqW17.data.request.work_date).slice(0, 10), W[17], "W17 exchange date snapshot");
    eq(reqW17.data.request.requester_shift_name, `E2E Day ${RUN_ID}`, "W17 requester day shift snapshot");
    eq(reqW17.data.request.target_shift_name, `E2E Evening ${RUN_ID}`, "W17 target evening shift snapshot");
    const targetTokenW17 = await notificationToken(e2.token, "hrm_shift_exchange_requested");
    const acceptW17 = await api("POST", `/hrm/shift-tokens/${targetTokenW17}/respond`, {
      token: e2.token,
      body: { action: "accept", note: "accept W17" },
    });
    eq(acceptW17.status, 200, "W17 target accepts");
    const approverTokenW17 = await notificationToken(
      e3.token,
      "hrm_shift_exchange_pending_approval",
    );
    const approveW17 = await api("POST", `/hrm/shift-tokens/${approverTokenW17}/respond`, {
      token: e3.token,
      body: { action: "approve", note: "approve W17" },
    });
    eq(approveW17.status, 200, "W17 approver approves");
    eq(approveW17.data.request.status, "approved", "W17 request approved");

    const rowsW17Ex = await query<any>(
      `SELECT * FROM employee_schedules
       WHERE shift_exchange_request_id = $1 AND work_date = $2::date`,
      [reqW17Id, W[17]],
    );
    eq(rowsW17Ex.rows.length, 2, "W17 approval creates exactly two exchange rows");
    const x6ExW17 = rowsW17Ex.rows.find((r) => r.employee_id === x6.employeeId);
    const e2ExW17 = rowsW17Ex.rows.find((r) => r.employee_id === e2.employeeId);
    truthy(x6ExW17 && e2ExW17, "W17 exchange rows exist for both employees");

    const jobW17 = await HrmWorkforceService.runDailyScheduleRecordJob(
      dhakaTime(W[18], "01:05"),
    );
    registerRunDate(W[17]);
    eq(jobW17.dates_processed, 1, "post-day job processes W17");
    eq(jobW17.details[0].work_date, W[17], "W17 detail date");
    eq(jobW17.details[0].status, "completed", "W17 run completed");

    const x6RowsW17 = await fetchScheduleRowsForEmployeeDate(x6.employeeId, W[17]);
    eq(x6RowsW17.length, 1, "x6 W17 single exchange row");
    eq(x6RowsW17[0].id, x6ExW17.id, "x6 W17 row remains exchange row");
    eq(x6RowsW17[0].status, "absent", "exchange row with no attendance records absent");
    eq(x6RowsW17[0].shift_id, eveningShiftId, "x6 W17 receives E2 evening shift");
    eq(
      tsMs(x6RowsW17[0].scheduled_start),
      tsMs(`${W[17]}T13:00:00+06:00`),
      "x6 W17 exchange start",
    );
    const e2RowsW17 = await fetchScheduleRowsForEmployeeDate(e2.employeeId, W[17]);
    eq(e2RowsW17.length, 1, "E2 W17 single exchange row");
    eq(e2RowsW17[0].id, e2ExW17.id, "E2 W17 row remains exchange row");
    eq(e2RowsW17[0].status, "absent", "E2 W17 exchange row records absent");
    eq(e2RowsW17[0].shift_id, dayShiftId, "E2 W17 receives x6 day shift");
    eq(
      tsMs(e2RowsW17[0].scheduled_start),
      tsMs(`${W[17]}T09:00:00+06:00`),
      "E2 W17 exchange start",
    );
    const e2AttW17 = await fetchAttendanceForEmployeeDate(e2.employeeId, W[17]);
    eq(e2AttW17, null, "absent exchange does not fabricate attendance");

    // Final invariant: no extra rows for W17 exchange pair.
    const totalW17Rows = await query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM employee_schedules
       WHERE employee_id = ANY($1::uuid[]) AND work_date = $2::date`,
      [[x6.employeeId, e2.employeeId], W[17]],
    );
    eq(totalW17Rows.rows[0].count, 2, "exchange outcomes create no duplicate rows on W17");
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
