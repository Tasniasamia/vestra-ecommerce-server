import crypto from "crypto";
import type { PoolClient } from "pg";
import { query, runQuery } from "../../config/db";
import { QueryBuilder } from "../../utils/query-builder";
import type { HrmEmployeeRecord } from "../../types";

export interface EmployeeListRow extends HrmEmployeeRecord {
  full_name: string;
  email: string;
  phone: string | null;
  avatar_url: string | null;
  user_is_active: boolean;
  user_is_verified: boolean;
  user_last_login_at: string | null;
  manager_name?: string | null;
  salary_currency?: string | null;
  current_salary?: string | number | null;
  assigned_shift_name?: string | null;
  assigned_shift_start_time?: string | null;
  assigned_shift_end_time?: string | null;
  assigned_shift_break_minutes?: number | null;
  assigned_shift_crosses_midnight?: boolean | null;
}

export interface SalaryRevisionRecord {
  id: string;
  employee_id: string;
  effective_from: string;
  basic_salary: string;
  house_rent_allowance: string;
  medical_allowance: string;
  transport_allowance: string;
  other_allowances: string;
  currency: string;
  change_type: string;
  designation: string | null;
  department: string | null;
  reason: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface PayrollEligibleEmployee {
  id: string;
  user_id: string;
  employee_code: string | null;
  full_name: string;
  email: string;
  department: string | null;
  designation: string | null;
  joined_at: string | null;
  termination_date: string | null;
  status: string;
  employment_type: string | null;
  assigned_shift_id: string | null;
  working_days: number[] | null;
  weekend_days: number[] | null;
  schedule_start_time: string | null;
  schedule_end_time: string | null;
  schedule_break_minutes: number | null;
  schedule_crosses_midnight: boolean | null;
  schedule_custom_enabled: boolean;
  shift_id: string | null;
  shift_name: string | null;
  shift_start_time: string | null;
  shift_end_time: string | null;
  shift_crosses_midnight: boolean | null;
  shift_break_minutes: number | null;
  shift_grace_late_minutes: number | null;
  shift_grace_early_minutes: number | null;
  fallback_salary: string | null;
  salary_revision_id: string | null;
  basic_salary: string | null;
  house_rent_allowance: string | null;
  medical_allowance: string | null;
  transport_allowance: string | null;
  other_allowances: string | null;
  salary_effective_from: string | null;
  salary_currency: string | null;
  salary_designation: string | null;
  salary_department: string | null;
}

export function grossSalaryFromRevision(input: {
  basic_salary?: string | number | null;
  house_rent_allowance?: string | number | null;
  medical_allowance?: string | number | null;
  transport_allowance?: string | number | null;
  other_allowances?: string | number | null;
}): number {
  return (
    Number(input.basic_salary ?? 0) +
    Number(input.house_rent_allowance ?? 0) +
    Number(input.medical_allowance ?? 0) +
    Number(input.transport_allowance ?? 0) +
    Number(input.other_allowances ?? 0)
  );
}

export const HrmEmployeeModel = {
  async findByUserId(userId: string, client?: PoolClient): Promise<HrmEmployeeRecord | null> {
    const { rows } = await runQuery<HrmEmployeeRecord>(
      client,
      "SELECT * FROM employees WHERE user_id = $1 LIMIT 1",
      [userId],
    );
    return rows[0] ?? null;
  },

  async findById(id: string, client?: PoolClient): Promise<HrmEmployeeRecord | null> {
    const { rows } = await runQuery<HrmEmployeeRecord>(
      client,
      "SELECT * FROM employees WHERE id = $1 LIMIT 1",
      [id],
    );
    return rows[0] ?? null;
  },

  async findByIdWithUser(id: string): Promise<Record<string, unknown> | null> {
    const { rows } = await query<Record<string, unknown>>(
      `SELECT e.*, u.full_name, u.email, u.phone, u.avatar_url,
              u.is_active AS user_is_active, u.is_verified AS user_is_verified,
              u.role AS user_role, u.last_login_at AS user_last_login_at, u.last_login_at,
              u.created_at AS user_created_at, u.updated_at AS user_updated_at,
              m.full_name AS manager_name,
              sh.name AS assigned_shift_name, sh.start_time AS assigned_shift_start_time,
              sh.end_time AS assigned_shift_end_time, sh.break_minutes AS assigned_shift_break_minutes,
              sh.crosses_midnight AS assigned_shift_crosses_midnight
       FROM employees e
       JOIN users u ON u.id = e.user_id
       LEFT JOIN employees me ON me.id = e.manager_id
       LEFT JOIN users m ON m.id = me.user_id
       LEFT JOIN shifts sh ON sh.id = e.assigned_shift_id
       WHERE e.id = $1
       LIMIT 1`,
      [id],
    );
    return rows[0] ?? null;
  },

  async list(filters: {
    page: number;
    limit: number;
    search?: string;
    status?: string;
    department?: string;
    sortBy?: string;
    sortDir?: "asc" | "desc";
  }): Promise<{ employees: EmployeeListRow[]; total: number }> {
    const qb = QueryBuilder.fromParams(
      {
        page: filters.page,
        limit: filters.limit,
        search: filters.search,
        sortBy: filters.sortBy ?? "e.created_at",
        sortDir: filters.sortDir ?? "desc",
      },
      {
        defaultSortBy: "e.created_at",
        defaultSortDir: "desc",
        allowedSortFields: [
          "e.created_at",
          "e.updated_at",
          "e.employee_code",
          "e.department",
          "e.designation",
          "e.joined_at",
          "e.salary",
          "e.status",
          "u.full_name",
          "u.email",
        ],
      },
    );
    qb.search(["u.full_name", "u.email", "e.employee_code", "e.department", "e.designation"]);
    if (filters.status) qb.where("e.status = ?", filters.status);
    if (filters.department) qb.where("e.department ILIKE ?", filters.department);

    const built = qb.build();
    const [countRes, listRes] = await Promise.all([
      query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM employees e JOIN users u ON u.id = e.user_id ${built.where}`,
        built.values,
      ),
      query<EmployeeListRow>(
        `SELECT e.*, u.full_name, u.email, u.phone, u.avatar_url,
                u.is_active AS user_is_active, u.is_verified AS user_is_verified,
                u.last_login_at AS user_last_login_at, u.last_login_at,
                u.created_at AS user_created_at, u.updated_at AS user_updated_at,
                mu.full_name AS manager_name,
                (SELECT sr.currency FROM employee_salary_revisions sr
                  WHERE sr.employee_id = e.id
                  ORDER BY sr.effective_from DESC, sr.created_at DESC LIMIT 1) AS salary_currency,
                sh.name AS assigned_shift_name, sh.start_time AS assigned_shift_start_time,
                sh.end_time AS assigned_shift_end_time, sh.break_minutes AS assigned_shift_break_minutes,
                sh.crosses_midnight AS assigned_shift_crosses_midnight
         FROM employees e
         JOIN users u ON u.id = e.user_id
         LEFT JOIN employees me ON me.id = e.manager_id
         LEFT JOIN users mu ON mu.id = me.user_id
         LEFT JOIN shifts sh ON sh.id = e.assigned_shift_id
         ${built.where}
         ${built.orderClause}
         ${built.limitClause}`,
        built.valuesWithPagination,
      ),
    ]);
    return { employees: listRes.rows, total: Number(countRes.rows[0]?.count ?? 0) };
  },

  async listSimpleActive(): Promise<
    Array<{
      id: string;
      user_id: string;
      employee_code: string | null;
      full_name: string;
      email: string;
      department: string | null;
      designation: string | null;
      status: string;
      joined_at: string | null;
      termination_date: string | null;
    }>
  > {
    const { rows } = await query<{
      id: string;
      user_id: string;
      employee_code: string | null;
      full_name: string;
      email: string;
      department: string | null;
      designation: string | null;
      status: string;
      joined_at: string | null;
      termination_date: string | null;
    }>(
      `SELECT e.id, e.user_id, e.employee_code, u.full_name, u.email,
              e.department, e.designation, e.status, e.joined_at, e.termination_date
       FROM employees e JOIN users u ON u.id = e.user_id
       WHERE e.status IN ('active','on_leave')
       ORDER BY u.full_name ASC`,
    );
    return rows;
  },

  /** Active/on-leave employees with user identity for shift exchange availability. */
  async listActiveForShiftExchange(client?: PoolClient): Promise<
    Array<HrmEmployeeRecord & { full_name: string; email: string }>
  > {
    const { rows } = await runQuery<HrmEmployeeRecord & { full_name: string; email: string }>(
      client,
      `SELECT e.*, u.full_name, u.email
       FROM employees e
       JOIN users u ON u.id = e.user_id
       WHERE e.status IN ('active','on_leave')
         AND u.is_active = TRUE
       ORDER BY u.full_name ASC`,
    );
    return rows;
  },

  /**
   * Every employee profile for the post-day schedule job. The job itself
   * decides eligibility per date (joining/termination dates, pattern, leave,
   * holiday and confirmed exchanges).
   */
  async listAllForDailySchedule(): Promise<HrmEmployeeRecord[]> {
    const { rows } = await query<HrmEmployeeRecord>(
      `SELECT * FROM employees ORDER BY created_at ASC`,
    );
    return rows;
  },

  async generateEmployeeCode(client: Pick<PoolClient, "query">): Promise<string> {
    for (let i = 0; i < 8; i++) {
      const code = `EMP-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
      const { rowCount } = await client.query(
        "SELECT 1 FROM employees WHERE employee_code = $1 LIMIT 1",
        [code],
      );
      if (!rowCount) return code;
    }
    return `EMP-${Date.now().toString(36).toUpperCase()}`;
  },

  async createWithClient(
    client: PoolClient,
    input: {
      userId: string;
      employeeCode: string;
      department?: string | null;
      designation?: string | null;
      salary: number;
      joinedAt?: string | null;
      status?: "active" | "on_leave" | "terminated";
      terminationDate?: string | null;
      managerId?: string | null;
      employmentType?: string;
      workLocation?: string | null;
      presentAddress?: string | null;
      assignedShiftId?: string | null;
      workingDays?: number[] | null;
      weekendDays?: number[] | null;
      scheduleStartTime?: string | null;
      scheduleEndTime?: string | null;
      scheduleBreakMinutes?: number | null;
      scheduleCrossesMidnight?: boolean | null;
      scheduleCustomEnabled?: boolean;
      createdBy?: string | null;
    },
  ): Promise<HrmEmployeeRecord> {
    const { rows } = await client.query<HrmEmployeeRecord>(
      `INSERT INTO employees
         (user_id, employee_code, department, designation, salary, joined_at, status,
          termination_date, manager_id, employment_type, work_location, present_address,
          assigned_shift_id, working_days, weekend_days, schedule_start_time, schedule_end_time,
          schedule_break_minutes, schedule_crosses_midnight, schedule_custom_enabled,
          created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,COALESCE($6::date, (NOW() AT TIME ZONE 'Asia/Dhaka')::date),$7,$8,$9,$10,$11,$12,
               $13,$14,$21,$15::time,$16::time,$17,$18,$19,$20,$20)
       RETURNING *`,
      [
        input.userId,
        input.employeeCode,
        input.department ?? null,
        input.designation ?? null,
        input.salary,
        input.joinedAt ?? null,
        input.status ?? "active",
        input.terminationDate ?? null,
        input.managerId ?? null,
        input.employmentType ?? "full_time",
        input.workLocation ?? null,
        input.presentAddress ?? null,
        input.assignedShiftId ?? null,
        input.workingDays ?? null,
        input.scheduleStartTime ?? null,
        input.scheduleEndTime ?? null,
        input.scheduleBreakMinutes ?? null,
        input.scheduleCrossesMidnight ?? null,
        input.scheduleCustomEnabled ?? false,
        input.createdBy ?? null,
        input.weekendDays ?? null,
      ],
    );
    return rows[0];
  },

  async updateWithClient(
    client: PoolClient,
    id: string,
    input: {
      department?: string | null;
      designation?: string | null;
      employeeCode?: string | null;
      status?: "active" | "on_leave" | "terminated";
      joinedAt?: string | null;
      terminationDate?: string | null;
      managerId?: string | null;
      employmentType?: string;
      workLocation?: string | null;
      presentAddress?: string | null;
      assignedShiftId?: string | null;
      workingDays?: number[] | null;
      weekendDays?: number[] | null;
      scheduleStartTime?: string | null;
      scheduleEndTime?: string | null;
      scheduleBreakMinutes?: number | null;
      scheduleCrossesMidnight?: boolean | null;
      scheduleCustomEnabled?: boolean;
      salary?: number;
      updatedBy?: string | null;
    },
  ): Promise<HrmEmployeeRecord | null> {
    const sets: string[] = [];
    const values: unknown[] = [id];
    let idx = 2;
    const add = (col: string, value: unknown) => {
      sets.push(`${col} = $${idx++}`);
      values.push(value);
    };
    if (input.department !== undefined) add("department", input.department);
    if (input.designation !== undefined) add("designation", input.designation);
    if (input.employeeCode !== undefined) add("employee_code", input.employeeCode);
    if (input.status !== undefined) add("status", input.status);
    if (input.joinedAt !== undefined) add("joined_at", input.joinedAt ?? null);
    if (input.terminationDate !== undefined) add("termination_date", input.terminationDate);
    if (input.managerId !== undefined) add("manager_id", input.managerId);
    if (input.employmentType !== undefined) add("employment_type", input.employmentType);
    if (input.workLocation !== undefined) add("work_location", input.workLocation);
    if (input.presentAddress !== undefined) add("present_address", input.presentAddress);
    if (input.assignedShiftId !== undefined) add("assigned_shift_id", input.assignedShiftId);
    if (input.workingDays !== undefined) add("working_days", input.workingDays);
    if (input.weekendDays !== undefined) add("weekend_days", input.weekendDays);
    if (input.scheduleStartTime !== undefined) add("schedule_start_time", input.scheduleStartTime);
    if (input.scheduleEndTime !== undefined) add("schedule_end_time", input.scheduleEndTime);
    if (input.scheduleBreakMinutes !== undefined) add("schedule_break_minutes", input.scheduleBreakMinutes);
    if (input.scheduleCrossesMidnight !== undefined) add("schedule_crosses_midnight", input.scheduleCrossesMidnight);
    if (input.scheduleCustomEnabled !== undefined) add("schedule_custom_enabled", input.scheduleCustomEnabled);
    if (input.salary !== undefined) add("salary", input.salary);
    if (input.updatedBy !== undefined) add("updated_by", input.updatedBy);
    sets.push("updated_at = NOW()");
    if (sets.length === 1) return this.findById(id, client);
    const { rows } = await client.query<HrmEmployeeRecord>(
      `UPDATE employees SET ${sets.join(", ")} WHERE id = $1 RETURNING *`,
      values,
    );
    return rows[0] ?? null;
  },

  async insertSalaryRevision(
    client: PoolClient,
    input: {
      employeeId: string;
      effectiveFrom: string;
      basicSalary: number;
      houseRentAllowance?: number;
      medicalAllowance?: number;
      transportAllowance?: number;
      otherAllowances?: number;
      currency?: string;
      changeType: string;
      designation?: string | null;
      department?: string | null;
      reason?: string | null;
      createdBy?: string | null;
    },
  ): Promise<SalaryRevisionRecord> {
    const { rows } = await client.query<SalaryRevisionRecord>(
      `INSERT INTO employee_salary_revisions
         (employee_id, effective_from, basic_salary, house_rent_allowance, medical_allowance,
          transport_allowance, other_allowances, currency, change_type, designation, department,
          reason, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [
        input.employeeId,
        input.effectiveFrom,
        input.basicSalary,
        input.houseRentAllowance ?? 0,
        input.medicalAllowance ?? 0,
        input.transportAllowance ?? 0,
        input.otherAllowances ?? 0,
        input.currency ?? "BDT",
        input.changeType,
        input.designation ?? null,
        input.department ?? null,
        input.reason ?? null,
        input.createdBy ?? null,
      ],
    );
    return rows[0];
  },

  async listSalaryRevisions(
    employeeId: string,
    filters?: {
      from?: string;
      to?: string;
      changeType?: string;
      department?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<{ revisions: SalaryRevisionRecord[]; total: number }> {
    const where: string[] = ["employee_id = $1"];
    const values: unknown[] = [employeeId];
    let idx = 2;
    if (filters?.from) {
      where.push(`effective_from >= $${idx++}::date`);
      values.push(filters.from);
    }
    if (filters?.to) {
      where.push(`effective_from <= $${idx++}::date`);
      values.push(filters.to);
    }
    if (filters?.changeType) {
      where.push(`change_type = $${idx++}`);
      values.push(filters.changeType);
    }
    if (filters?.department) {
      where.push(`department ILIKE $${idx++}`);
      values.push(filters.department);
    }
    const whereSql = where.join(" AND ");
    const countRes = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM employee_salary_revisions WHERE ${whereSql}`,
      values,
    );
    let pageSql = "";
    const pageValues = [...values];
    if (filters?.page && filters?.limit) {
      pageSql = ` LIMIT $${idx++} OFFSET $${idx++}`;
      pageValues.push(filters.limit, (filters.page - 1) * filters.limit);
    }
    const { rows } = await query<SalaryRevisionRecord>(
      `SELECT * FROM employee_salary_revisions
       WHERE ${whereSql}
       ORDER BY effective_from DESC, created_at DESC${pageSql}`,
      pageValues,
    );
    return { revisions: rows, total: Number(countRes.rows[0]?.count ?? 0) };
  },

  async listEligibleForPayroll(
    periodStart: string,
    periodEnd: string,
    client?: PoolClient,
  ): Promise<PayrollEligibleEmployee[]> {
    const { rows } = await runQuery<PayrollEligibleEmployee>(
      client,
      `SELECT e.id, e.user_id, e.employee_code, u.full_name, u.email,
              e.department, e.designation, e.joined_at, e.termination_date, e.status,
              e.employment_type, e.assigned_shift_id, e.working_days, e.weekend_days,
              e.schedule_start_time, e.schedule_end_time, e.schedule_break_minutes,
              e.schedule_crosses_midnight, e.schedule_custom_enabled,
              sh.id AS shift_id, sh.name AS shift_name, sh.start_time AS shift_start_time,
              sh.end_time AS shift_end_time, sh.crosses_midnight AS shift_crosses_midnight,
              sh.break_minutes AS shift_break_minutes,
              sh.grace_late_minutes AS shift_grace_late_minutes,
              sh.grace_early_minutes AS shift_grace_early_minutes,
              e.salary AS fallback_salary,
              sr.id AS salary_revision_id,
              sr.basic_salary, sr.house_rent_allowance, sr.medical_allowance,
              sr.transport_allowance, sr.other_allowances,
              sr.effective_from AS salary_effective_from, sr.currency AS salary_currency,
              sr.designation AS salary_designation, sr.department AS salary_department
       FROM employees e
       JOIN users u ON u.id = e.user_id
       LEFT JOIN shifts sh ON sh.id = e.assigned_shift_id
       LEFT JOIN LATERAL (
         SELECT * FROM employee_salary_revisions r
         WHERE r.employee_id = e.id AND r.effective_from <= $2::date
         ORDER BY r.effective_from DESC, r.created_at DESC
         LIMIT 1
       ) sr ON TRUE
       WHERE e.joined_at IS NOT NULL AND e.joined_at <= $2::date
         AND (
           e.status IN ('active','on_leave')
           OR (e.status = 'terminated' AND e.termination_date IS NOT NULL AND e.termination_date >= $1::date)
         )
       ORDER BY u.full_name ASC`,
      [periodStart, periodEnd],
    );
    return rows;
  },

  async existsForUser(userId: string): Promise<boolean> {
    const { rowCount } = await query("SELECT 1 FROM employees WHERE user_id = $1 LIMIT 1", [userId]);
    return Boolean(rowCount);
  },
};
