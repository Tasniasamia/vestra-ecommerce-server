import "dotenv/config";
import crypto from "crypto";
import { query, pool } from "../src/config/db";
import { UserModel } from "../src/models/user.model";
import { hashPassword, sha256 } from "../src/utils/crypto";

const API = "http://localhost:5000/api/v1";
const RUN = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`;
const EMAIL_PREFIX = `smoke.${RUN}`;
const PASSWORD = "SmokePass123";
const KNOWN_OTP = "123456";

let passed = 0;
const failures: string[] = [];
function ok(cond: unknown, label: string, extra?: unknown) {
  if (cond) {
    passed += 1;
    console.log(`PASS ${label}`);
  } else {
    failures.push(label);
    console.log(`FAIL ${label}`, extra !== undefined ? JSON.stringify(extra) : "");
  }
}

type ApiRes = { status: number; body: any; data: any };

async function api(method: string, path: string, opts: { token?: string; body?: unknown } = {}): Promise<ApiRes> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const res = await fetch(`${API}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, data: body?.data };
}

async function main() {
  const health = await api("GET", "/health");
  ok(health.status === 200 && health.body?.success, "health check", health.body);

  const adminEmail = `${EMAIL_PREFIX}.admin@example.com`;
  const adminUser = await UserModel.create({
    fullName: `Smoke Admin ${RUN}`,
    email: adminEmail,
    passwordHash: await hashPassword(PASSWORD),
    role: "admin",
  });
  await UserModel.markVerified(adminUser.id);
  const adminLogin = await api("POST", "/auth/login", { body: { email: adminEmail, password: PASSWORD } });
  ok(adminLogin.status === 200 && adminLogin.data?.accessToken, "admin login", adminLogin.body);
  const token: string = adminLogin.data.accessToken;

  // ------------------------------------------------------------------ Revenue
  const rev = await api("GET", "/payments/revenue?year=2027", { token });
  ok(
    rev.status === 200 &&
      Array.isArray(rev.data?.months) &&
      rev.data.months.length === 12 &&
      rev.data.months.every((m: any, i: number) => m.month === i + 1 && typeof m.revenue === "number") &&
      Array.isArray(rev.data?.years) &&
      typeof rev.data?.total === "number" &&
      typeof rev.data?.currency === "string" &&
      rev.data.year === 2027,
    "revenue overview returns 12 months for selected year",
    rev.body,
  );
  const revBad = await api("GET", "/payments/revenue?year=1800", { token });
  ok(revBad.status === 400, "revenue invalid year rejected", revBad.body);
  const revNoAuth = await api("GET", "/payments/revenue");
  ok(revNoAuth.status === 401, "revenue requires auth", revNoAuth.body);

  // ------------------------------------------------------------------ Employee create + weekend
  const deptName = `Smoke Dept ${RUN}`;
  const empEmail = `${EMAIL_PREFIX}.emp@example.com`;
  const joinedAt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const createEmp = await api("POST", "/hrm/employees", {
    token,
    body: {
      full_name: `Smoke Employee ${RUN}`,
      email: empEmail,
      password: PASSWORD,
      department: deptName,
      designation: "Engineer",
      joined_at: joinedAt,
      employment_type: "full_time",
      basic_salary: 1000,
      house_rent_allowance: 0,
      medical_allowance: 0,
      transport_allowance: 0,
      other_allowances: 0,
      currency: "USD",
      working_days: [0, 1, 2, 3, 4],
      weekend_days: [5, 6],
      schedule_custom_enabled: true,
      schedule_start_time: "09:00",
      schedule_end_time: "18:00",
      schedule_break_minutes: 0,
    },
  });
  ok(createEmp.status === 201, "create employee with weekend Fri+Sat", createEmp.body);
  const emp = createEmp.data?.employee;
  const empId: string = emp?.id;
  const empUserId: string = emp?.user_id;
  ok(emp?.weekend_days?.length === 2 && emp.weekend_days.join(",") === "5,6", "weekend days persisted", emp?.weekend_days);
  ok(
    createEmp.data?.work_config?.weekend_days?.join(",") === "5,6" &&
      createEmp.data?.work_config?.working_days?.join(",") === "0,1,2,3,4",
    "work config exposes weekend days",
    createEmp.data?.work_config,
  );

  const overlapEmp = await api("POST", "/hrm/employees", {
    token,
    body: {
      full_name: `Smoke Bad ${RUN}`,
      email: `${EMAIL_PREFIX}.bad@example.com`,
      password: PASSWORD,
      basic_salary: 500,
      currency: "BDT",
      joined_at: joinedAt,
      working_days: [1, 2, 3],
      weekend_days: [1],
    },
  });
  ok(overlapEmp.status === 400, "weekend overlap with working days rejected", overlapEmp.body);

  const tooManyWeekend = await api("PATCH", `/hrm/employees/${empId}`, {
    token,
    body: { working_days: [0], weekend_days: [4, 5, 6] },
  });
  ok(tooManyWeekend.status === 400, "more than 2 weekend days rejected", tooManyWeekend.body);

  const overlapPatch = await api("PATCH", `/hrm/employees/${empId}`, {
    token,
    body: { working_days: [0, 1, 2, 3, 4], weekend_days: [4, 5] },
  });
  ok(overlapPatch.status === 400, "weekend overlap rejected on update", overlapPatch.body);

  // ------------------------------------------------------------------ Department API
  const deptRes = await api(
    "GET",
    `/hrm/departments?search=${encodeURIComponent(deptName)}&is_active=true&page=1&limit=2&sort_by=name&sort_dir=asc`,
    { token },
  );
  ok(
    deptRes.status === 200 &&
      deptRes.data?.departments?.some((d: any) => d.name === deptName) &&
      deptRes.data?.pagination?.page === 1 &&
      deptRes.data?.pagination?.limit === 2 &&
      typeof deptRes.data?.pagination?.total === "number",
    "department search/filter/pagination/sort combined",
    deptRes.body,
  );

  // ------------------------------------------------------------------ Users filters + unverified state
  const usersUnverified = await api(
    "GET",
    `/auth/all?search=${encodeURIComponent(EMAIL_PREFIX)}&role=employee&is_verified=false&is_active=true&sort_by=last_login_at&sort_dir=desc`,
    { token },
  );
  const unverifiedUser = usersUnverified.data?.users?.find((u: any) => u.email === empEmail);
  ok(
    usersUnverified.status === 200 &&
      Boolean(unverifiedUser) &&
      unverifiedUser.is_verified === false &&
      unverifiedUser.is_active === true &&
      unverifiedUser.last_login_at === null &&
      Boolean(unverifiedUser.updated_at),
    "admin users verified/active/search/role filters + never logged in",
    usersUnverified.body,
  );

  // ------------------------------------------------------------------ OTP first login
  const loginUnverified = await api("POST", "/auth/login", { body: { email: empEmail, password: PASSWORD } });
  ok(
    loginUnverified.status === 403 &&
      loginUnverified.data?.requiresVerification === true &&
      !loginUnverified.data?.accessToken &&
      !loginUnverified.body?.accessToken,
    "unverified worker login blocked without session",
    loginUnverified.body,
  );
  const otpRows = await query<{ id: string; otp_hash: string; attempts: number }>(
    `SELECT id, otp_hash, attempts FROM email_otps WHERE user_id = $1 AND purpose = 'register' ORDER BY created_at DESC LIMIT 1`,
    [empUserId],
  );
  ok(otpRows.rows.length === 1 && otpRows.rows[0].otp_hash !== "", "login triggers OTP record", otpRows.rows.length);

  const lastLoginBefore = await query<{ last_login_at: string | null }>(
    "SELECT last_login_at FROM users WHERE id = $1",
    [empUserId],
  );
  ok(lastLoginBefore.rows[0]?.last_login_at === null, "failed/unverified login does not update last login", lastLoginBefore.rows[0]);

  // Expired OTP is rejected before hashing, so any code is fine.
  await query("UPDATE email_otps SET expires_at = NOW() - interval '1 minute' WHERE id = $1", [
    otpRows.rows[0].id,
  ]);
  const expiredOtp = await api("POST", "/auth/verify-otp", {
    body: { email: empEmail, otp: KNOWN_OTP, purpose: "register" },
  });
  ok(
    expiredOtp.status === 400 && /expired/i.test(expiredOtp.body?.message ?? ""),
    "expired OTP rejected",
    expiredOtp.body,
  );

  // Revive the row with a known hash to test the failed-attempt limit.
  await query(
    `UPDATE email_otps
     SET consumed_at = NULL, expires_at = NOW() + interval '10 minutes', otp_hash = $2, attempts = 0
     WHERE id = $1`,
    [otpRows.rows[0].id, sha256(KNOWN_OTP)],
  );
  for (let i = 0; i < 5; i += 1) {
    const wrongOtp = await api("POST", "/auth/verify-otp", {
      body: { email: empEmail, otp: "000000", purpose: "register" },
    });
    ok(wrongOtp.status === 400, `wrong OTP attempt ${i + 1} rejected`, wrongOtp.body);
  }
  const lockedOtp = await api("POST", "/auth/verify-otp", {
    body: { email: empEmail, otp: KNOWN_OTP, purpose: "register" },
  });
  ok(lockedOtp.status === 429, "OTP locked after max failed attempts", lockedOtp.body);
  const stillUnverified = await query<{ is_verified: boolean }>(
    "SELECT is_verified FROM users WHERE id = $1",
    [empUserId],
  );
  ok(stillUnverified.rows[0]?.is_verified === false, "locked OTP does not verify user", stillUnverified.rows[0]);

  // Issue a fresh active OTP row with the known code for the success path.
  await query(
    `UPDATE email_otps
     SET consumed_at = NULL, expires_at = NOW() + interval '10 minutes', otp_hash = $2, attempts = 0
     WHERE id = $1`,
    [otpRows.rows[0].id, sha256(KNOWN_OTP)],
  );
  const verify = await api("POST", "/auth/verify-otp", {
    body: { email: empEmail, otp: KNOWN_OTP, purpose: "register" },
  });
  ok(
    verify.status === 200 &&
      Boolean(verify.data?.accessToken) &&
      Boolean(verify.data?.refreshToken) &&
      Boolean(verify.data?.sessionId) &&
      verify.data?.verified === true,
    "verify OTP marks verified and completes login session",
    verify.body,
  );
  const verifiedToken: string = verify.data?.accessToken;
  const me = await api("GET", "/auth/me", { token: verifiedToken });
  ok(me.status === 200 && me.data?.user?.email === empEmail, "session token works after OTP verification", me.body);

  const empAfter = await query<{ is_verified: boolean; last_login_at: string | null; role: string }>(
    "SELECT is_verified, last_login_at, role FROM users WHERE id = $1",
    [empUserId],
  );
  ok(
    empAfter.rows[0]?.is_verified === true &&
      empAfter.rows[0]?.last_login_at !== null &&
      empAfter.rows[0]?.role === "employee",
    "verified flag, last login and role persisted",
    empAfter.rows[0],
  );

  const reuseOtp = await api("POST", "/auth/verify-otp", {
    body: { email: empEmail, otp: KNOWN_OTP, purpose: "register" },
  });
  ok(reuseOtp.status >= 400 && reuseOtp.status < 500, "used OTP rejected", reuseOtp.body);

  const loginAfter = await api("POST", "/auth/login", { body: { email: empEmail, password: PASSWORD } });
  ok(loginAfter.status === 200 && Boolean(loginAfter.data?.accessToken), "verified employee login succeeds", loginAfter.body);
  const loginToken: string = loginAfter.data.accessToken;

  const usersVerified = await api(
    "GET",
    `/auth/all?search=${encodeURIComponent(empEmail)}&is_verified=true&is_active=true`,
    { token },
  );
  const vUser = usersVerified.data?.users?.[0];
  ok(
    usersVerified.status === 200 &&
      vUser?.is_verified === true &&
      typeof vUser?.last_login_at === "string" &&
      typeof vUser?.updated_at === "string",
    "verified filter returns verified worker with last login",
    usersVerified.body,
  );

  // ------------------------------------------------------------------ Salary revisions
  const initialDetail = await api("GET", `/hrm/employees/${empId}`, { token });
  const initialRev = initialDetail.data?.salary_history?.[0];
  ok(
    initialDetail.status === 200 &&
      initialRev?.change_type === "initial" &&
      initialRev?.currency === "USD" &&
      Number(initialRev?.basic_salary) === 1000,
    "initial salary revision stored with currency",
    initialDetail.body,
  );

  const baseRevision = {
    effective_from: joinedAt,
    basic_salary: 1000,
    house_rent_allowance: 0,
    medical_allowance: 0,
    transport_allowance: 0,
    other_allowances: 0,
    currency: "USD",
    change_type: "increment",
    designation: "Engineer",
    department: deptName,
  };

  const noop = await api("POST", `/hrm/employees/${empId}/salary-revisions`, { token, body: baseRevision });
  ok(
    noop.status === 200 && noop.data?.unchanged === true && noop.body?.message === "No changes detected.",
    "unchanged salary revision is no-op",
    noop.body,
  );
  const afterNoop = await api("GET", `/hrm/employees/${empId}/salary-history`, { token });
  ok(
    afterNoop.status === 200 &&
      afterNoop.data?.salary_history?.length === 1 &&
      afterNoop.data?.pagination?.total === 1 &&
      typeof afterNoop.data?.salary_history?.[0]?.updated_at === "string",
    "no-op revision does not insert duplicate",
    afterNoop.body,
  );

  const missingDept = await api("POST", `/hrm/employees/${empId}/salary-revisions`, {
    token,
    body: { ...baseRevision, basic_salary: 1100, department: "" },
  });
  ok(missingDept.status === 400, "salary revision requires department", missingDept.body);

  const incLower = await api("POST", `/hrm/employees/${empId}/salary-revisions`, {
    token,
    body: { ...baseRevision, basic_salary: 900 },
  });
  ok(incLower.status === 400, "increment lower than previous rejected", incLower.body);

  const decHigher = await api("POST", `/hrm/employees/${empId}/salary-revisions`, {
    token,
    body: { ...baseRevision, basic_salary: 1100, change_type: "decrement" },
  });
  ok(decHigher.status === 400, "decrement higher than previous rejected", decHigher.body);

  const decOk = await api("POST", `/hrm/employees/${empId}/salary-revisions`, {
    token,
    body: { ...baseRevision, basic_salary: 800, change_type: "decrement", reason: "Correction" },
  });
  ok(
    decOk.status === 201 && decOk.data?.salary_history?.[0]?.change_type === "decrement",
    "valid decrement recorded",
    decOk.body,
  );

  const incCrossLower = await api("POST", `/hrm/employees/${empId}/salary-revisions`, {
    token,
    body: { ...baseRevision, basic_salary: 90000, currency: "BDT", change_type: "increment" },
  });
  ok(incCrossLower.status === 400, "currency-converted increment comparison rejects lower gross", incCrossLower.body);

  const incCrossOk = await api("POST", `/hrm/employees/${empId}/salary-revisions`, {
    token,
    body: { ...baseRevision, basic_salary: 100000, currency: "BDT", change_type: "increment" },
  });
  ok(
    incCrossOk.status === 201 && incCrossOk.data?.salary_history?.[0]?.currency === "BDT",
    "currency-converted increment accepted and recorded",
    incCrossOk.body,
  );

  const histInc = await api(
    "GET",
    `/hrm/employees/${empId}/salary-history?change_type=increment&department=${encodeURIComponent(deptName)}&from=${joinedAt}&to=${joinedAt}&page=1&limit=1`,
    { token },
  );
  ok(
    histInc.status === 200 &&
      histInc.data?.salary_history?.length === 1 &&
      histInc.data.salary_history[0].change_type === "increment" &&
      histInc.data.pagination?.page === 1 &&
      histInc.data.pagination?.limit === 1 &&
      histInc.data.pagination?.total === 1,
    "salary history filters (date/type/department/pagination) combined",
    histInc.body,
  );
  const histBad = await api(
    "GET",
    `/hrm/employees/${empId}/salary-history?from=2027-12-31&to=2027-01-01`,
    { token },
  );
  ok(histBad.status === 400, "salary history invalid date range rejected", histBad.body);

  const detailFinal = await api("GET", `/hrm/employees/${empId}`, { token });
  ok(
    detailFinal.status === 200 &&
      Array.isArray(detailFinal.data?.salary_history) &&
      detailFinal.data.salary_history.length === 3 &&
      detailFinal.data.employee.department === deptName,
    "employee detail returns salary history array",
    {
      department: detailFinal.data?.employee?.department,
      history: detailFinal.data?.salary_history?.length,
    },
  );
  const listEmp = await api("GET", `/hrm/employees?search=${encodeURIComponent(empEmail)}`, { token });
  ok(
    listEmp.status === 200 && listEmp.data?.employees?.[0]?.salary_currency === "BDT",
    "employee list exposes latest salary currency",
    listEmp.body,
  );

  // ------------------------------------------------------------------ Leave filters
  const leaveRes = await api(
    "GET",
    `/hrm/leave-requests?search=${encodeURIComponent("smoke-no-match-" + RUN)}&department=${encodeURIComponent(deptName)}&status=pending&page=1&limit=10`,
    { token },
  );
  ok(
    leaveRes.status === 200 &&
      Array.isArray(leaveRes.data?.requests ?? leaveRes.data?.leave_requests) &&
      (leaveRes.data?.pagination?.page === 1),
    "leave requests combined search/department/status filters",
    leaveRes.body,
  );

  // ------------------------------------------------------------------ Cleanup
  try {
    const ids = [adminUser.id, empUserId];
    await query("DELETE FROM notifications WHERE user_id = ANY($1::uuid[])", [ids]);
    await query("DELETE FROM email_otps WHERE user_id = ANY($1::uuid[])", [ids]);
    await query("DELETE FROM refresh_tokens WHERE user_id = ANY($1::uuid[])", [ids]);
    await query(
      "DELETE FROM user_activity_sessions WHERE user_id = ANY($1::uuid[]) OR employee_id = $2",
      [ids, empId],
    );
    await query("DELETE FROM employee_permissions WHERE user_id = ANY($1::uuid[])", [ids]);
    await query("DELETE FROM employee_salary_revisions WHERE employee_id = $1", [empId]);
    await query("DELETE FROM attendance_records WHERE employee_id = $1", [empId]);
    await query("DELETE FROM employee_schedules WHERE employee_id = $1", [empId]);
    await query("DELETE FROM leave_requests WHERE employee_id = $1", [empId]);
    await query(
      "DELETE FROM hrm_audit_logs WHERE actor_user_id = ANY($1::uuid[]) OR actor_email LIKE $2 OR actor_email LIKE $3",
      [ids, `${EMAIL_PREFIX}.%`, adminEmail],
    );
    await query("DELETE FROM employees WHERE id = $1", [empId]);
    await query("DELETE FROM departments WHERE name = $1", [deptName]);
    await query("DELETE FROM users WHERE id = ANY($1::uuid[])", [ids]);
    console.log("Cleanup complete.");
  } catch (err) {
    console.log("CLEANUP ERROR", err);
  }
}

main()
  .catch((err) => {
    failures.push(`unexpected: ${err instanceof Error ? err.message : String(err)}`);
    console.error(err);
  })
  .finally(async () => {
    await pool.end();
    console.log(`\nSMOKE RESULT: ${passed} passed, ${failures.length} failed`);
    if (failures.length) {
      console.log("FAILURES:\n  " + failures.join("\n  "));
      process.exitCode = 1;
    }
  });
