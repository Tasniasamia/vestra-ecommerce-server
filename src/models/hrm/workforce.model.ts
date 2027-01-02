import type { PoolClient } from "pg";
import { query, runQuery } from "../../config/db";

export interface ShiftRecord {
  id: string;
  name: string;
  start_time: string;
  end_time: string;
  crosses_midnight: boolean;
  break_minutes: number;
  grace_late_minutes: number;
  grace_early_minutes: number;
  is_active: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export type ScheduleStatus =
  | "assigned"
  | "worked"
  | "attempt"
  | "absent"
  | "completed"
  | "cancelled"
  | "swapped";

export interface ScheduleRecord {
  id: string;
  employee_id: string;
  shift_id: string | null;
  work_date: string;
  scheduled_start: string;
  scheduled_end: string;
  status: ScheduleStatus;
  source_schedule_id: string | null;
  shift_exchange_request_id: string | null;
  /** Stored break/crosses snapshot (nullable on legacy rows). */
  break_minutes: number | null;
  crosses_midnight: boolean | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ScheduleWithDetails extends ScheduleRecord {
  employee_name: string;
  employee_code: string | null;
  employee_user_id: string;
  employee_employment_type: string | null;
  shift_name: string;
  shift_start_time: string | null;
  shift_end_time: string | null;
  shift_crosses_midnight: boolean;
  shift_break_minutes: number;
  grace_late_minutes: number;
  grace_early_minutes: number;
}

export interface DailyScheduleRunRecord {
  work_date: string;
  status: "processing" | "completed" | "failed";
  attempts: number;
  employees_processed: number;
  records_created: number;
  records_updated: number;
  attendance_linked: number;
  last_error: string | null;
  started_at: string | null;
  completed_at: string | null;
  updated_at: string;
}

export interface AttendanceRecord {
  id: string;
  employee_id: string;
  schedule_id: string | null;
  work_date: string;
  clock_in_at: string;
  clock_out_at: string | null;
  status: "present" | "late" | "early_leave" | "late_and_early" | "half_day" | "absent";
  late_minutes: number;
  early_leave_minutes: number;
  overtime_minutes: number;
  worked_minutes: number;
  late_seconds: number;
  early_leave_seconds: number;
  overtime_seconds: number;
  worked_seconds: number;
  auto_clocked_out: boolean;
  auto_clocked_out_at: string | null;
  source: "self" | "admin";
  note: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface AttendanceWithDetails extends AttendanceRecord {
  employee_name: string;
  employee_code: string | null;
  shift_name: string | null;
}

export interface HolidayRecord {
  id: string;
  holiday_date: string;
  name: string;
  is_paid: boolean;
  note: string | null;
  created_at: string;
  updated_at: string;
}

export interface SpecialWorkingDayRecord {
  id: string;
  work_date: string;
  name: string;
  note: string | null;
  created_at: string;
  updated_at: string;
}

export interface LeaveTypeRecord {
  id: string;
  code: string;
  name: string;
  is_paid: boolean;
  annual_quota_days: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface LeaveRequestRecord {
  id: string;
  employee_id: string;
  leave_type_id: string;
  start_date: string;
  end_date: string;
  total_days: string;
  is_partial_day: boolean;
  partial_hours: string | null;
  reason: string;
  attachment_url: string | null;
  status: "pending" | "approved" | "rejected" | "cancelled";
  reviewed_by: string | null;
  reviewed_at: string | null;
  decision_note: string | null;
  created_at: string;
  updated_at: string;
}

export interface LeaveRequestWithDetails extends LeaveRequestRecord {
  employee_name: string;
  employee_code: string | null;
  employee_user_id: string;
  employee_email: string;
  employee_department: string | null;
  leave_type_name: string;
  leave_type_code: string;
  is_paid: boolean;
  annual_quota_days: string;
  reviewer_name?: string | null;
}

export interface ShiftExchangeRecord {
  id: string;
  requester_employee_id: string;
  requester_schedule_id: string | null;
  target_employee_id: string;
  target_schedule_id: string | null;
  work_date: string | null;
  requester_shift_id: string | null;
  target_shift_id: string | null;
  requester_shift_name: string | null;
  target_shift_name: string | null;
  requester_employment_type: string | null;
  target_employment_type: string | null;
  requester_scheduled_start: string | null;
  requester_scheduled_end: string | null;
  target_scheduled_start: string | null;
  target_scheduled_end: string | null;
  requester_break_minutes: number;
  target_break_minutes: number;
  requester_crosses_midnight: boolean;
  target_crosses_midnight: boolean;
  status: "pending_target" | "pending_approval" | "approved" | "rejected" | "cancelled" | "expired";
  requester_note: string | null;
  target_note: string | null;
  approver_note: string | null;
  target_responded_at: string | null;
  approver_id: string | null;
  approver_decided_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ShiftExchangeWithDetails extends ShiftExchangeRecord {
  requester_name: string;
  requester_code: string | null;
  requester_user_id: string;
  target_name: string;
  target_code: string | null;
  target_user_id: string;
  target_email: string;
  work_date: string;
  requester_work_date: string;
  target_work_date: string;
  requester_shift_name: string;
  target_shift_name: string;
  requester_scheduled_start: string;
  requester_scheduled_end: string;
  target_scheduled_start: string;
  target_scheduled_end: string;
  requester_employment_type: string;
  target_employment_type: string;
}

export interface ShiftExchangeTokenRecord {
  id: string;
  request_id: string;
  recipient_type: "target" | "approver";
  recipient_user_id: string;
  recipient_email: string;
  token_hash: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface ShiftExchangeTokenWithRequest extends ShiftExchangeTokenRecord {
  request_status: ShiftExchangeRecord["status"];
}

const SHIFT_EXCHANGE_SELECT = `
  SELECT ser.*,
         ru.full_name AS requester_name, re.employee_code AS requester_code, re.user_id AS requester_user_id,
         tu.full_name AS target_name, te.employee_code AS target_code, te.user_id AS target_user_id,
         tu.email AS target_email,
         COALESCE(ser.work_date, rs.work_date, ts.work_date)::text AS work_date,
         COALESCE(ser.work_date, rs.work_date)::text AS requester_work_date,
         COALESCE(ser.work_date, ts.work_date)::text AS target_work_date,
         COALESCE(ser.requester_shift_name, rsh.name, 'Custom schedule') AS requester_shift_name,
         COALESCE(ser.target_shift_name, tsh.name, 'Custom schedule') AS target_shift_name,
         COALESCE(ser.requester_scheduled_start, rs.scheduled_start) AS requester_scheduled_start,
         COALESCE(ser.requester_scheduled_end, rs.scheduled_end) AS requester_scheduled_end,
         COALESCE(ser.target_scheduled_start, ts.scheduled_start) AS target_scheduled_start,
         COALESCE(ser.target_scheduled_end, ts.scheduled_end) AS target_scheduled_end,
         COALESCE(ser.requester_employment_type, re.employment_type, 'full_time') AS requester_employment_type,
         COALESCE(ser.target_employment_type, te.employment_type, 'full_time') AS target_employment_type,
         CASE WHEN ser.work_date IS NOT NULL THEN ser.requester_break_minutes
              ELSE COALESCE(rsh.break_minutes, 0) END AS requester_break_minutes,
         CASE WHEN ser.work_date IS NOT NULL THEN ser.target_break_minutes
              ELSE COALESCE(tsh.break_minutes, 0) END AS target_break_minutes,
         CASE WHEN ser.work_date IS NOT NULL THEN ser.requester_crosses_midnight
              ELSE COALESCE(rsh.crosses_midnight, FALSE) END AS requester_crosses_midnight,
         CASE WHEN ser.work_date IS NOT NULL THEN ser.target_crosses_midnight
              ELSE COALESCE(tsh.crosses_midnight, FALSE) END AS target_crosses_midnight
  FROM shift_exchange_requests ser
  JOIN employees re ON re.id = ser.requester_employee_id
  JOIN users ru ON ru.id = re.user_id
  JOIN employees te ON te.id = ser.target_employee_id
  JOIN users tu ON tu.id = te.user_id
  LEFT JOIN employee_schedules rs ON rs.id = ser.requester_schedule_id
  LEFT JOIN employee_schedules ts ON ts.id = ser.target_schedule_id
  LEFT JOIN shifts rsh ON rsh.id = COALESCE(ser.requester_shift_id, rs.shift_id)
  LEFT JOIN shifts tsh ON tsh.id = COALESCE(ser.target_shift_id, ts.shift_id)
`;

export const HrmWorkforceModel = {
  /* ------------------------------ Shifts ------------------------------ */
  async listShifts(activeOnly = false): Promise<ShiftRecord[]> {
    const { rows } = await query<ShiftRecord>(
      `SELECT * FROM shifts ${activeOnly ? "WHERE is_active = TRUE" : ""}
       ORDER BY is_active DESC, name ASC`,
    );
    return rows;
  },

  async findShiftById(id: string, client?: PoolClient): Promise<ShiftRecord | null> {
    const { rows } = await runQuery<ShiftRecord>(
      client,
      "SELECT * FROM shifts WHERE id = $1 LIMIT 1",
      [id],
    );
    return rows[0] ?? null;
  },

  async createShift(
    client: PoolClient,
    input: {
      name: string;
      startTime: string;
      endTime: string;
      crossesMidnight: boolean;
      breakMinutes: number;
      graceLateMinutes: number;
      graceEarlyMinutes: number;
      createdBy: string;
    },
  ): Promise<ShiftRecord> {
    const { rows } = await client.query<ShiftRecord>(
      `INSERT INTO shifts
         (name, start_time, end_time, crosses_midnight, break_minutes,
          grace_late_minutes, grace_early_minutes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [
        input.name,
        input.startTime,
        input.endTime,
        input.crossesMidnight,
        input.breakMinutes,
        input.graceLateMinutes,
        input.graceEarlyMinutes,
        input.createdBy,
      ],
    );
    return rows[0];
  },

  async updateShift(
    client: PoolClient,
    id: string,
    input: {
      name?: string;
      startTime?: string;
      endTime?: string;
      crossesMidnight?: boolean;
      breakMinutes?: number;
      graceLateMinutes?: number;
      graceEarlyMinutes?: number;
      isActive?: boolean;
    },
  ): Promise<ShiftRecord | null> {
    const { rows } = await client.query<ShiftRecord>(
      `UPDATE shifts SET
         name = COALESCE($2, name),
         start_time = COALESCE($3, start_time),
         end_time = COALESCE($4, end_time),
         crosses_midnight = COALESCE($5, crosses_midnight),
         break_minutes = COALESCE($6, break_minutes),
         grace_late_minutes = COALESCE($7, grace_late_minutes),
         grace_early_minutes = COALESCE($8, grace_early_minutes),
         is_active = COALESCE($9, is_active),
         updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [
        id,
        input.name ?? null,
        input.startTime ?? null,
        input.endTime ?? null,
        input.crossesMidnight ?? null,
        input.breakMinutes ?? null,
        input.graceLateMinutes ?? null,
        input.graceEarlyMinutes ?? null,
        input.isActive ?? null,
      ],
    );
    return rows[0] ?? null;
  },

  async deleteShift(client: PoolClient, id: string): Promise<boolean> {
    const res = await client.query("DELETE FROM shifts WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },

  /* ----------------------------- Schedules ---------------------------- */
  async listSchedules(filters: {
    from?: string;
    to?: string;
    employeeId?: string;
    status?: string;
    recordedOnly?: boolean;
    today?: string;
    page: number;
    limit: number;
  }): Promise<{ schedules: ScheduleWithDetails[]; total: number }> {
    const all = await this.listScheduleRows(filters);
    const filtered = filters.status ? all.filter((row) => row.status === filters.status) : all;
    const offset = (filters.page - 1) * filters.limit;
    return {
      schedules: filtered.slice(offset, offset + filters.limit),
      total: filtered.length,
    };
  },

  /** All explicit roster rows matching the filters (no pagination). */
  async listScheduleRows(filters: {
    from?: string;
    to?: string;
    employeeId?: string;
    recordedOnly?: boolean;
    today?: string;
  }): Promise<ScheduleWithDetails[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;
    if (filters.from) {
      conditions.push(`s.work_date >= $${idx++}::date`);
      values.push(filters.from);
    }
    if (filters.to) {
      conditions.push(`s.work_date <= $${idx++}::date`);
      values.push(filters.to);
    }
    if (filters.employeeId) {
      conditions.push(`s.employee_id = $${idx++}`);
      values.push(filters.employeeId);
    }
    if (filters.recordedOnly) {
      // Recorded schedule view: completed past dates and confirmed exchange
      // assignments only. Pre-generated future/today rows are never shown.
      conditions.push(
        `(s.work_date < $${idx++}::date OR s.shift_exchange_request_id IS NOT NULL)`,
      );
      values.push(filters.today ?? new Date().toISOString().slice(0, 10));
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const { rows } = await query<ScheduleWithDetails>(
      `SELECT s.*, u.full_name AS employee_name, e.employee_code, e.user_id AS employee_user_id,
              e.employment_type AS employee_employment_type,
              COALESCE(sh.name, 'Custom schedule') AS shift_name,
              sh.start_time AS shift_start_time, sh.end_time AS shift_end_time,
              COALESCE(sh.crosses_midnight, FALSE) AS shift_crosses_midnight,
              COALESCE(sh.break_minutes, 0) AS shift_break_minutes,
              COALESCE(sh.grace_late_minutes, 0) AS grace_late_minutes,
              COALESCE(sh.grace_early_minutes, 0) AS grace_early_minutes
       FROM employee_schedules s
       JOIN employees e ON e.id = s.employee_id
       JOIN users u ON u.id = e.user_id
       LEFT JOIN shifts sh ON sh.id = s.shift_id
       ${where}
       ORDER BY s.work_date DESC, u.full_name ASC`,
      values,
    );
    return rows;
  },

  async findScheduleById(id: string, client?: PoolClient): Promise<ScheduleWithDetails | null> {
    const { rows } = await runQuery<ScheduleWithDetails>(
      client,
      `SELECT s.*, u.full_name AS employee_name, e.employee_code, e.user_id AS employee_user_id,
              e.employment_type AS employee_employment_type,
              COALESCE(sh.name, 'Custom schedule') AS shift_name,
              sh.start_time AS shift_start_time, sh.end_time AS shift_end_time,
              COALESCE(sh.crosses_midnight, FALSE) AS shift_crosses_midnight,
              COALESCE(sh.break_minutes, 0) AS shift_break_minutes,
              COALESCE(sh.grace_late_minutes, 0) AS grace_late_minutes,
              COALESCE(sh.grace_early_minutes, 0) AS grace_early_minutes
       FROM employee_schedules s
       JOIN employees e ON e.id = s.employee_id
       JOIN users u ON u.id = e.user_id
       LEFT JOIN shifts sh ON sh.id = s.shift_id
       WHERE s.id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ?? null;
  },

  async insertSchedule(
    client: PoolClient,
    input: {
      employeeId: string;
      shiftId: string | null;
      workDate: string;
      scheduledStart: string;
      scheduledEnd: string;
      status?: ScheduleStatus;
      createdBy: string | null;
      sourceScheduleId?: string | null;
      shiftExchangeRequestId?: string | null;
      breakMinutes?: number | null;
      crossesMidnight?: boolean | null;
    },
  ): Promise<ScheduleRecord | null> {
    const { rows } = await client.query<ScheduleRecord>(
      `INSERT INTO employee_schedules
         (employee_id, shift_id, work_date, scheduled_start, scheduled_end, status,
          source_schedule_id, shift_exchange_request_id, break_minutes, crosses_midnight,
          created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [
        input.employeeId,
        input.shiftId,
        input.workDate,
        input.scheduledStart,
        input.scheduledEnd,
        input.status ?? "assigned",
        input.sourceScheduleId ?? null,
        input.shiftExchangeRequestId ?? null,
        input.breakMinutes ?? null,
        input.crossesMidnight ?? null,
        input.createdBy,
      ],
    );
    return rows[0] ?? null;
  },

  async updateSchedule(
    client: PoolClient,
    id: string,
    input: {
      shiftId: string | null;
      workDate: string;
      scheduledStart: string;
      scheduledEnd: string;
    },
  ): Promise<ScheduleRecord | null> {
    const { rows } = await client.query<ScheduleRecord>(
      `UPDATE employee_schedules SET
         shift_id = $2, work_date = $3::date, scheduled_start = $4, scheduled_end = $5,
         updated_at = NOW()
       WHERE id = $1 AND status = 'assigned' AND shift_exchange_request_id IS NULL
       RETURNING *`,
      [id, input.shiftId, input.workDate, input.scheduledStart, input.scheduledEnd],
    );
    return rows[0] ?? null;
  },

  async cancelSchedule(client: PoolClient, id: string): Promise<ScheduleRecord | null> {
    const { rows } = await client.query<ScheduleRecord>(
      `UPDATE employee_schedules SET status = 'cancelled', updated_at = NOW()
       WHERE id = $1 AND status = 'assigned' AND shift_exchange_request_id IS NULL RETURNING *`,
      [id],
    );
    return rows[0] ?? null;
  },

  async updateScheduleStatus(
    client: PoolClient,
    id: string,
    status: ScheduleStatus,
  ): Promise<ScheduleRecord | null> {
    const { rows } = await client.query<ScheduleRecord>(
      `UPDATE employee_schedules SET status = $2, updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id, status],
    );
    return rows[0] ?? null;
  },

  /**
   * Active record for an employee/date. Confirmed-exchange rows take priority
   * over legacy rows. Does not create anything.
   */
  async findActiveScheduleRowForEmployeeDate(
    employeeId: string,
    workDate: string,
    client?: PoolClient,
  ): Promise<ScheduleRecord | null> {
    const { rows } = await runQuery<ScheduleRecord>(
      client,
      `SELECT * FROM employee_schedules
       WHERE employee_id = $1 AND work_date = $2::date
         AND status IN ('assigned','worked','attempt','absent','completed')
       ORDER BY (shift_exchange_request_id IS NOT NULL) DESC, created_at DESC
       LIMIT 1`,
      [employeeId, workDate],
    );
    return rows[0] ?? null;
  },

  /** Mark legacy pre-generated `assigned` rows on a date as swapped. */
  async markLegacyAssignedSwappedForDate(
    client: PoolClient,
    employeeIds: string[],
    workDate: string,
  ): Promise<ScheduleRecord[]> {
    const { rows } = await client.query<ScheduleRecord>(
      `UPDATE employee_schedules SET status = 'swapped', updated_at = NOW()
       WHERE employee_id = ANY($1::uuid[]) AND work_date = $2::date
         AND shift_exchange_request_id IS NULL AND status = 'assigned'
       RETURNING *`,
      [employeeIds, workDate],
    );
    return rows;
  },

  async listEmployeeSchedulesInRange(
    employeeId: string,
    from: string,
    to: string,
    client?: PoolClient,
  ): Promise<ScheduleWithDetails[]> {
    const { rows } = await runQuery<ScheduleWithDetails>(
      client,
      `SELECT s.*, u.full_name AS employee_name, e.employee_code, e.user_id AS employee_user_id,
              e.employment_type AS employee_employment_type,
              COALESCE(sh.name, 'Custom schedule') AS shift_name,
              sh.start_time AS shift_start_time, sh.end_time AS shift_end_time,
              COALESCE(sh.crosses_midnight, FALSE) AS shift_crosses_midnight,
              COALESCE(sh.break_minutes, 0) AS shift_break_minutes,
              COALESCE(sh.grace_late_minutes, 0) AS grace_late_minutes,
              COALESCE(sh.grace_early_minutes, 0) AS grace_early_minutes
       FROM employee_schedules s
       JOIN employees e ON e.id = s.employee_id
       JOIN users u ON u.id = e.user_id
       LEFT JOIN shifts sh ON sh.id = s.shift_id
       WHERE s.employee_id = $1 AND s.work_date >= $2::date AND s.work_date <= $3::date
         AND s.status IN ('assigned','worked','attempt','absent','completed')
       ORDER BY s.work_date ASC`,
      [employeeId, from, to],
    );
    return rows;
  },

  /**
   * Roster rows of every status in a range (joined shift details). Used by the
   * schedule resolver so cancelled/swapped rows can override weekly patterns.
   */
  async listEmployeeScheduleRowsInRange(
    employeeId: string,
    from: string,
    to: string,
    client?: PoolClient,
  ): Promise<ScheduleWithDetails[]> {
    const { rows } = await runQuery<ScheduleWithDetails>(
      client,
      `SELECT s.*, u.full_name AS employee_name, e.employee_code, e.user_id AS employee_user_id,
              e.employment_type AS employee_employment_type,
              COALESCE(sh.name, 'Custom schedule') AS shift_name,
              sh.start_time AS shift_start_time, sh.end_time AS shift_end_time,
              COALESCE(sh.crosses_midnight, FALSE) AS shift_crosses_midnight,
              COALESCE(sh.break_minutes, 0) AS shift_break_minutes,
              COALESCE(sh.grace_late_minutes, 0) AS grace_late_minutes,
              COALESCE(sh.grace_early_minutes, 0) AS grace_early_minutes
       FROM employee_schedules s
       JOIN employees e ON e.id = s.employee_id
       JOIN users u ON u.id = e.user_id
       LEFT JOIN shifts sh ON sh.id = s.shift_id
       WHERE s.employee_id = $1 AND s.work_date >= $2::date AND s.work_date <= $3::date
       ORDER BY s.work_date ASC, s.created_at DESC`,
      [employeeId, from, to],
    );
    return rows;
  },

  /**
   * Lightweight schedule calendar for payroll: returns every scheduled,
   * worked, attempt, absent, completed, cancelled or swapped-away row in the
   * range with its status.
   */
  async listScheduleCalendar(
    employeeId: string,
    from: string,
    to: string,
    client?: PoolClient,
  ): Promise<Array<{ work_date: string; status: string }>> {
    const { rows } = await runQuery<{ work_date: string; status: string }>(
      client,
      `SELECT work_date, status
       FROM employee_schedules
       WHERE employee_id = $1
         AND work_date >= $2::date AND work_date <= $3::date
         AND status IN ('assigned','worked','attempt','absent','completed','swapped','cancelled')
       ORDER BY work_date ASC`,
      [employeeId, from, to],
    );
    return rows;
  },

  /* ---------------------- Daily schedule run tracking ------------------- */
  async listDailyScheduleRuns(client?: PoolClient): Promise<DailyScheduleRunRecord[]> {
    const { rows } = await runQuery<DailyScheduleRunRecord>(
      client,
      `SELECT * FROM hrm_daily_schedule_runs ORDER BY work_date ASC`,
    );
    return rows;
  },

  async claimDailyScheduleRun(workDate: string): Promise<DailyScheduleRunRecord> {
    const { rows } = await query<DailyScheduleRunRecord>(
      `INSERT INTO hrm_daily_schedule_runs (work_date, status, attempts, started_at, updated_at)
       VALUES ($1::date, 'processing', 1, NOW(), NOW())
       ON CONFLICT (work_date) DO UPDATE SET
         status = 'processing',
         attempts = hrm_daily_schedule_runs.attempts + 1,
         started_at = NOW(),
         completed_at = NULL,
         last_error = NULL,
         updated_at = NOW()
       RETURNING *`,
      [workDate],
    );
    return rows[0];
  },

  async finishDailyScheduleRun(
    workDate: string,
    input: {
      status: "processing" | "completed" | "failed";
      employeesProcessed: number;
      recordsCreated: number;
      recordsUpdated: number;
      attendanceLinked: number;
      lastError?: string | null;
    },
  ): Promise<DailyScheduleRunRecord | null> {
    const { rows } = await query<DailyScheduleRunRecord>(
      `UPDATE hrm_daily_schedule_runs SET
         status = $2::varchar,
         employees_processed = $3,
         records_created = $4,
         records_updated = $5,
         attendance_linked = $6,
         last_error = $7,
         completed_at = CASE WHEN $2::varchar = 'completed' THEN NOW() ELSE NULL END,
         updated_at = NOW()
       WHERE work_date = $1::date
       RETURNING *`,
      [
        workDate,
        input.status,
        input.employeesProcessed,
        input.recordsCreated,
        input.recordsUpdated,
        input.attendanceLinked,
        input.lastError ?? null,
      ],
    );
    return rows[0] ?? null;
  },

  /** Dates on which an employee already has an open/confirmed exchange. */
  async listExchangeBusyDates(
    employeeId: string,
    from: string,
    to: string,
    client?: PoolClient,
  ): Promise<Array<{ work_date: string; kind: "pending" | "confirmed" }>> {
    const { rows } = await runQuery<{ work_date: string; kind: "pending" | "confirmed" }>(
      client,
      `SELECT work_date::text AS work_date, 'pending'::text AS kind
       FROM shift_exchange_requests
       WHERE work_date IS NOT NULL
         AND work_date >= $2::date AND work_date <= $3::date
         AND status IN ('pending_target','pending_approval')
         AND (requester_employee_id = $1 OR target_employee_id = $1)
       UNION
       SELECT work_date::text AS work_date, 'confirmed'::text AS kind
       FROM employee_schedules
       WHERE employee_id = $1
         AND work_date >= $2::date AND work_date <= $3::date
         AND shift_exchange_request_id IS NOT NULL
         AND status IN ('assigned','worked','attempt','absent')`,
      [employeeId, from, to],
    );
    return rows;
  },

  /** Employee ids that already have an open/confirmed exchange on a date. */
  async listEmployeeIdsBusyOnExchangeDate(
    workDate: string,
    client?: PoolClient,
  ): Promise<string[]> {
    const { rows } = await runQuery<{ employee_id: string }>(
      client,
      `SELECT requester_employee_id AS employee_id
       FROM shift_exchange_requests
       WHERE work_date = $1::date AND status IN ('pending_target','pending_approval')
       UNION
       SELECT target_employee_id AS employee_id
       FROM shift_exchange_requests
       WHERE work_date = $1::date AND status IN ('pending_target','pending_approval')
       UNION
       SELECT employee_id
       FROM employee_schedules
       WHERE work_date = $1::date
         AND shift_exchange_request_id IS NOT NULL
         AND status IN ('assigned','worked','attempt','absent')`,
      [workDate],
    );
    return rows.map((row) => row.employee_id);
  },

  /**
   * Whether any employee has a conflicting open/confirmed exchange on a date.
   * Used at approval time to revalidate that nothing else claimed the date.
   */
  async hasExchangeConflictForDate(
    workDate: string,
    employeeIds: string[],
    excludeRequestId: string,
    client?: PoolClient,
  ): Promise<boolean> {
    const { rowCount } = await runQuery(
      client,
      `SELECT 1 FROM shift_exchange_requests
       WHERE work_date = $1::date
         AND id <> $2
         AND status IN ('pending_target','pending_approval')
         AND (requester_employee_id = ANY($3::uuid[]) OR target_employee_id = ANY($3::uuid[]))
       UNION ALL
       SELECT 1 FROM employee_schedules
       WHERE work_date = $1::date
         AND employee_id = ANY($3::uuid[])
         AND shift_exchange_request_id IS NOT NULL
         AND status IN ('assigned','worked','attempt','absent')
       LIMIT 1`,
      [workDate, excludeRequestId, employeeIds],
    );
    return Boolean(rowCount);
  },

  /* ---------------------------- Attendance ---------------------------- */
  async findAttendanceByEmployeeDate(
    employeeId: string,
    workDate: string,
    client?: PoolClient,
  ): Promise<AttendanceRecord | null> {
    const { rows } = await runQuery<AttendanceRecord>(
      client,
      "SELECT * FROM attendance_records WHERE employee_id = $1 AND work_date = $2::date LIMIT 1",
      [employeeId, workDate],
    );
    return rows[0] ?? null;
  },

  async findAttendanceById(id: string, client?: PoolClient): Promise<AttendanceWithDetails | null> {
    const { rows } = await runQuery<AttendanceWithDetails>(
      client,
      `SELECT a.*, u.full_name AS employee_name, e.employee_code, sh.name AS shift_name
       FROM attendance_records a
       JOIN employees e ON e.id = a.employee_id
       JOIN users u ON u.id = e.user_id
       LEFT JOIN employee_schedules s ON s.id = a.schedule_id
       LEFT JOIN shifts sh ON sh.id = s.shift_id
       WHERE a.id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ?? null;
  },

  async listAttendance(filters: {
    from?: string;
    to?: string;
    employeeId?: string;
    status?: string;
    page: number;
    limit: number;
  }): Promise<{ records: AttendanceWithDetails[]; total: number }> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;
    if (filters.from) {
      conditions.push(`a.work_date >= $${idx++}::date`);
      values.push(filters.from);
    }
    if (filters.to) {
      conditions.push(`a.work_date <= $${idx++}::date`);
      values.push(filters.to);
    }
    if (filters.employeeId) {
      conditions.push(`a.employee_id = $${idx++}`);
      values.push(filters.employeeId);
    }
    if (filters.status) {
      conditions.push(`a.status = $${idx++}`);
      values.push(filters.status);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const offset = (filters.page - 1) * filters.limit;
    const [countRes, listRes] = await Promise.all([
      query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM attendance_records a ${where}`,
        values,
      ),
      query<AttendanceWithDetails>(
        `SELECT a.*, u.full_name AS employee_name, e.employee_code, sh.name AS shift_name
         FROM attendance_records a
         JOIN employees e ON e.id = a.employee_id
         JOIN users u ON u.id = e.user_id
         LEFT JOIN employee_schedules s ON s.id = a.schedule_id
         LEFT JOIN shifts sh ON sh.id = s.shift_id
         ${where}
         ORDER BY a.work_date DESC, a.created_at DESC
         LIMIT $${idx++} OFFSET $${idx++}`,
        [...values, filters.limit, offset],
      ),
    ]);
    return { records: listRes.rows, total: Number(countRes.rows[0]?.count ?? 0) };
  },

  async insertAttendance(
    client: PoolClient,
    input: {
      employeeId: string;
      scheduleId: string | null;
      workDate: string;
      clockInAt: string;
      clockOutAt: string | null;
      status: string;
      lateMinutes: number;
      earlyLeaveMinutes: number;
      overtimeMinutes: number;
      workedMinutes: number;
      lateSeconds?: number;
      earlyLeaveSeconds?: number;
      overtimeSeconds?: number;
      workedSeconds?: number;
      source: "self" | "admin";
      note?: string | null;
      actorUserId: string;
    },
  ): Promise<AttendanceRecord> {
    const { rows } = await client.query<AttendanceRecord>(
      `INSERT INTO attendance_records
         (employee_id, schedule_id, work_date, clock_in_at, clock_out_at, status,
          late_minutes, early_leave_minutes, overtime_minutes, worked_minutes,
          late_seconds, early_leave_seconds, overtime_seconds, worked_seconds,
          source, note, created_by, updated_by)
       VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$17)
       RETURNING *`,
      [
        input.employeeId,
        input.scheduleId,
        input.workDate,
        input.clockInAt,
        input.clockOutAt,
        input.status,
        input.lateMinutes,
        input.earlyLeaveMinutes,
        input.overtimeMinutes,
        input.workedMinutes,
        input.lateSeconds ?? 0,
        input.earlyLeaveSeconds ?? 0,
        input.overtimeSeconds ?? 0,
        input.workedSeconds ?? 0,
        input.source,
        input.note ?? null,
        input.actorUserId,
      ],
    );
    return rows[0];
  },

  async updateAttendance(
    client: PoolClient,
    id: string,
    input: {
      scheduleId: string | null;
      clockInAt: string;
      clockOutAt: string | null;
      status: string;
      lateMinutes: number;
      earlyLeaveMinutes: number;
      overtimeMinutes: number;
      workedMinutes: number;
      lateSeconds?: number;
      earlyLeaveSeconds?: number;
      overtimeSeconds?: number;
      workedSeconds?: number;
      source: "self" | "admin";
      note?: string | null;
      actorUserId: string;
    },
  ): Promise<AttendanceRecord | null> {
    const { rows } = await client.query<AttendanceRecord>(
      `UPDATE attendance_records SET
         schedule_id = $2, clock_in_at = $3, clock_out_at = $4, status = $5,
         late_minutes = $6, early_leave_minutes = $7, overtime_minutes = $8,
         worked_minutes = $9, late_seconds = $10, early_leave_seconds = $11,
         overtime_seconds = $12, worked_seconds = $13, source = $14, note = $15,
         auto_clocked_out = FALSE, auto_clocked_out_at = NULL,
         updated_by = $16, updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [
        id,
        input.scheduleId,
        input.clockInAt,
        input.clockOutAt,
        input.status,
        input.lateMinutes,
        input.earlyLeaveMinutes,
        input.overtimeMinutes,
        input.workedMinutes,
        input.lateSeconds ?? 0,
        input.earlyLeaveSeconds ?? 0,
        input.overtimeSeconds ?? 0,
        input.workedSeconds ?? 0,
        input.source,
        input.note ?? null,
        input.actorUserId,
      ],
    );
    return rows[0] ?? null;
  },

  async listAttendanceForPeriod(
    employeeId: string,
    start: string,
    end: string,
    client?: PoolClient,
  ): Promise<AttendanceRecord[]> {
    const { rows } = await runQuery<AttendanceRecord>(
      client,
      `SELECT * FROM attendance_records
       WHERE employee_id = $1 AND work_date >= $2::date AND work_date <= $3::date
       ORDER BY work_date ASC`,
      [employeeId, start, end],
    );
    return rows;
  },

  /** Open (not yet clocked-out) attendance records for the server-side auto clock-out job. */
  async listOpenAttendance(client?: PoolClient, limit = 500): Promise<AttendanceRecord[]> {
    const { rows } = await runQuery<AttendanceRecord>(
      client,
      // Explicitly recorded absences are never "open" shifts; auto clock-out
      // must not overwrite an absent day with a computed present/late status.
      `SELECT * FROM attendance_records
       WHERE clock_out_at IS NULL AND status <> 'absent'
       ORDER BY work_date ASC, clock_in_at ASC
       LIMIT $1`,
      [limit],
    );
    return rows;
  },

  /**
   * Server-side automatic clock-out. Only closes a record that is still open,
   * so a manual earlier clock-out is never overwritten.
   */
  async autoClockOutAttendance(
    client: PoolClient,
    id: string,
    input: {
      clockOutAt: string;
      status: string;
      lateMinutes: number;
      earlyLeaveMinutes: number;
      overtimeMinutes: number;
      workedMinutes: number;
      lateSeconds: number;
      earlyLeaveSeconds: number;
      overtimeSeconds: number;
      workedSeconds: number;
    },
  ): Promise<AttendanceRecord | null> {
    const { rows } = await client.query<AttendanceRecord>(
      `UPDATE attendance_records SET
         clock_out_at = $2,
         status = $3,
         late_minutes = $4,
         early_leave_minutes = $5,
         overtime_minutes = $6,
         worked_minutes = $7,
         late_seconds = $8,
         early_leave_seconds = $9,
         overtime_seconds = $10,
         worked_seconds = $11,
         auto_clocked_out = TRUE,
         auto_clocked_out_at = $2,
         updated_at = NOW()
       WHERE id = $1 AND clock_out_at IS NULL AND status <> 'absent'
       RETURNING *`,
      [
        id,
        input.clockOutAt,
        input.status,
        input.lateMinutes,
        input.earlyLeaveMinutes,
        input.overtimeMinutes,
        input.workedMinutes,
        input.lateSeconds,
        input.earlyLeaveSeconds,
        input.overtimeSeconds,
        input.workedSeconds,
      ],
    );
    return rows[0] ?? null;
  },

  async deleteAttendance(client: PoolClient, id: string): Promise<boolean> {
    const res = await client.query("DELETE FROM attendance_records WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },

  /** Associate an existing attendance record with a schedule record. */
  async linkAttendanceToSchedule(
    client: PoolClient,
    attendanceId: string,
    scheduleId: string,
  ): Promise<boolean> {
    const res = await client.query<AttendanceRecord>(
      `UPDATE attendance_records SET schedule_id = $2, updated_at = NOW()
       WHERE id = $1 AND (schedule_id IS NULL OR schedule_id <> $2)
       RETURNING *`,
      [attendanceId, scheduleId],
    );
    return (res.rowCount ?? 0) > 0;
  },

  /** Detach any attendance row from an invalidated legacy schedule row. */
  async unlinkAttendanceFromSchedule(client: PoolClient, scheduleId: string): Promise<number> {
    const res = await client.query(
      `UPDATE attendance_records SET schedule_id = NULL, updated_at = NOW()
       WHERE schedule_id = $1`,
      [scheduleId],
    );
    return res.rowCount ?? 0;
  },

  /* ----------------------------- Holidays ----------------------------- */
  async listHolidays(filters?: { from?: string; to?: string }): Promise<HolidayRecord[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;
    if (filters?.from) {
      conditions.push(`holiday_date >= $${idx++}::date`);
      values.push(filters.from);
    }
    if (filters?.to) {
      conditions.push(`holiday_date <= $${idx++}::date`);
      values.push(filters.to);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const { rows } = await query<HolidayRecord>(
      `SELECT * FROM holidays ${where} ORDER BY holiday_date ASC`,
      values,
    );
    return rows;
  },

  async createHoliday(
    client: PoolClient,
    input: { holidayDate: string; name: string; isPaid: boolean; note?: string | null; createdBy: string },
  ): Promise<HolidayRecord> {
    const { rows } = await client.query<HolidayRecord>(
      `INSERT INTO holidays (holiday_date, name, is_paid, note, created_by)
       VALUES ($1::date, $2, $3, $4, $5) RETURNING *`,
      [input.holidayDate, input.name, input.isPaid, input.note ?? null, input.createdBy],
    );
    return rows[0];
  },

  async updateHoliday(
    client: PoolClient,
    id: string,
    input: { holidayDate?: string; name?: string; isPaid?: boolean; note?: string | null },
  ): Promise<HolidayRecord | null> {
    const { rows } = await client.query<HolidayRecord>(
      `UPDATE holidays SET
         holiday_date = COALESCE($2::date, holiday_date),
         name = COALESCE($3, name),
         is_paid = COALESCE($4, is_paid),
         note = COALESCE($5, note),
         updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id, input.holidayDate ?? null, input.name ?? null, input.isPaid ?? null, input.note ?? null],
    );
    return rows[0] ?? null;
  },

  async deleteHoliday(client: PoolClient, id: string): Promise<boolean> {
    const res = await client.query("DELETE FROM holidays WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },

  async listHolidaysInRange(start: string, end: string, client?: PoolClient): Promise<HolidayRecord[]> {
    const { rows } = await runQuery<HolidayRecord>(
      client,
      `SELECT * FROM holidays WHERE holiday_date >= $1::date AND holiday_date <= $2::date
       ORDER BY holiday_date ASC`,
      [start, end],
    );
    return rows;
  },

  /* ------------------------ Special working days ---------------------- */
  async listSpecialWorkingDays(filters?: {
    from?: string;
    to?: string;
  }): Promise<SpecialWorkingDayRecord[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;
    if (filters?.from) {
      conditions.push(`work_date >= $${idx++}::date`);
      values.push(filters.from);
    }
    if (filters?.to) {
      conditions.push(`work_date <= $${idx++}::date`);
      values.push(filters.to);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const { rows } = await query<SpecialWorkingDayRecord>(
      `SELECT * FROM special_working_days ${where} ORDER BY work_date ASC`,
      values,
    );
    return rows;
  },

  async createSpecialWorkingDay(
    client: PoolClient,
    input: { workDate: string; name: string; note?: string | null; createdBy: string },
  ): Promise<SpecialWorkingDayRecord> {
    const { rows } = await client.query<SpecialWorkingDayRecord>(
      `INSERT INTO special_working_days (work_date, name, note, created_by)
       VALUES ($1::date, $2, $3, $4) RETURNING *`,
      [input.workDate, input.name, input.note ?? null, input.createdBy],
    );
    return rows[0];
  },

  async updateSpecialWorkingDay(
    client: PoolClient,
    id: string,
    input: { workDate?: string; name?: string; note?: string | null },
  ): Promise<SpecialWorkingDayRecord | null> {
    const { rows } = await client.query<SpecialWorkingDayRecord>(
      `UPDATE special_working_days SET
         work_date = COALESCE($2::date, work_date),
         name = COALESCE($3, name),
         note = COALESCE($4, note),
         updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id, input.workDate ?? null, input.name ?? null, input.note ?? null],
    );
    return rows[0] ?? null;
  },

  async deleteSpecialWorkingDay(client: PoolClient, id: string): Promise<boolean> {
    const res = await client.query("DELETE FROM special_working_days WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },

  async listSpecialWorkingDaysInRange(
    start: string,
    end: string,
    client?: PoolClient,
  ): Promise<SpecialWorkingDayRecord[]> {
    const { rows } = await runQuery<SpecialWorkingDayRecord>(
      client,
      `SELECT * FROM special_working_days
       WHERE work_date >= $1::date AND work_date <= $2::date
       ORDER BY work_date ASC`,
      [start, end],
    );
    return rows;
  },

  /* ------------------------------ Leave ------------------------------- */
  async listLeaveTypes(activeOnly = false): Promise<LeaveTypeRecord[]> {
    const { rows } = await query<LeaveTypeRecord>(
      `SELECT * FROM leave_types ${activeOnly ? "WHERE is_active = TRUE" : ""}
       ORDER BY is_active DESC, name ASC`,
    );
    return rows;
  },

  async findLeaveTypeById(id: string, client?: PoolClient): Promise<LeaveTypeRecord | null> {
    const { rows } = await runQuery<LeaveTypeRecord>(
      client,
      "SELECT * FROM leave_types WHERE id = $1 LIMIT 1",
      [id],
    );
    return rows[0] ?? null;
  },

  async createLeaveType(
    client: PoolClient,
    input: {
      code: string;
      name: string;
      isPaid: boolean;
      annualQuotaDays: number;
      createdBy: string;
    },
  ): Promise<LeaveTypeRecord> {
    const { rows } = await client.query<LeaveTypeRecord>(
      `INSERT INTO leave_types (code, name, is_paid, annual_quota_days, created_by)
       VALUES (LOWER($1), $2, $3, $4, $5) RETURNING *`,
      [input.code, input.name, input.isPaid, input.annualQuotaDays, input.createdBy],
    );
    return rows[0];
  },

  async updateLeaveType(
    client: PoolClient,
    id: string,
    input: { name?: string; isPaid?: boolean; annualQuotaDays?: number; isActive?: boolean },
  ): Promise<LeaveTypeRecord | null> {
    const { rows } = await client.query<LeaveTypeRecord>(
      `UPDATE leave_types SET
         name = COALESCE($2, name),
         is_paid = COALESCE($3, is_paid),
         annual_quota_days = COALESCE($4, annual_quota_days),
         is_active = COALESCE($5, is_active),
         updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id, input.name ?? null, input.isPaid ?? null, input.annualQuotaDays ?? null, input.isActive ?? null],
    );
    return rows[0] ?? null;
  },

  async ensureLeaveAllocations(
    employeeId: string,
    year: number,
    createdBy: string | null,
    client?: PoolClient,
  ): Promise<void> {
    await runQuery(
      client,
      `INSERT INTO leave_ledger
         (employee_id, leave_type_id, leave_year, entry_type, days, reference_type, note, created_by)
       SELECT $1, lt.id, $2, 'allocation', lt.annual_quota_days, 'quota', 'Annual entitlement', $3
       FROM leave_types lt
       WHERE lt.is_active = TRUE
       ON CONFLICT (employee_id, leave_type_id, leave_year) WHERE entry_type = 'allocation'
       DO NOTHING`,
      [employeeId, year, createdBy],
    );
  },

  async getLeaveBalances(
    employeeId: string,
    year: number,
    createdBy: string | null = null,
    client?: PoolClient,
  ): Promise<
    Array<{
      leave_type_id: string;
      code: string;
      name: string;
      is_paid: boolean;
      annual_quota_days: string;
      balance_days: string;
    }>
  > {
    await this.ensureLeaveAllocations(employeeId, year, createdBy, client);
    const { rows } = await runQuery<{
      leave_type_id: string;
      code: string;
      name: string;
      is_paid: boolean;
      annual_quota_days: string;
      balance_days: string;
    }>(
      client,
      `SELECT lt.id AS leave_type_id, lt.code, lt.name, lt.is_paid, lt.annual_quota_days,
              COALESCE(SUM(ll.days), 0) AS balance_days
       FROM leave_types lt
       LEFT JOIN leave_ledger ll
         ON ll.leave_type_id = lt.id AND ll.employee_id = $1 AND ll.leave_year = $2
       WHERE lt.is_active = TRUE
       GROUP BY lt.id
       ORDER BY lt.name ASC`,
      [employeeId, year],
    );
    return rows;
  },

  async insertLeaveLedger(
    client: PoolClient,
    input: {
      employeeId: string;
      leaveTypeId: string;
      leaveYear: number;
      entryType: "allocation" | "usage" | "cancellation" | "adjustment";
      days: number;
      referenceType?: string | null;
      referenceId?: string | null;
      note?: string | null;
      createdBy?: string | null;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO leave_ledger
         (employee_id, leave_type_id, leave_year, entry_type, days, reference_type, reference_id, note, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        input.employeeId,
        input.leaveTypeId,
        input.leaveYear,
        input.entryType,
        input.days,
        input.referenceType ?? null,
        input.referenceId ?? null,
        input.note ?? null,
        input.createdBy ?? null,
      ],
    );
  },

  async listLeaveRequests(filters: {
    employeeId?: string;
    status?: string;
    from?: string;
    to?: string;
    search?: string;
    department?: string;
    page: number;
    limit: number;
  }): Promise<{ requests: LeaveRequestWithDetails[]; total: number }> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;
    if (filters.employeeId) {
      conditions.push(`lr.employee_id = $${idx++}`);
      values.push(filters.employeeId);
    }
    if (filters.status) {
      conditions.push(`lr.status = $${idx++}`);
      values.push(filters.status);
    }
    if (filters.from) {
      conditions.push(`lr.end_date >= $${idx++}::date`);
      values.push(filters.from);
    }
    if (filters.to) {
      conditions.push(`lr.start_date <= $${idx++}::date`);
      values.push(filters.to);
    }
    if (filters.search?.trim()) {
      conditions.push(
        `(u.full_name ILIKE $${idx} OR COALESCE(e.employee_code, '') ILIKE $${idx} OR u.email ILIKE $${idx} OR lr.reason ILIKE $${idx} OR lt.name ILIKE $${idx})`,
      );
      values.push(`%${filters.search.trim()}%`);
      idx += 1;
    }
    if (filters.department?.trim()) {
      conditions.push(`e.department ILIKE $${idx++}`);
      values.push(`%${filters.department.trim()}%`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const offset = (filters.page - 1) * filters.limit;
    const [countRes, listRes] = await Promise.all([
      query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM leave_requests lr
         JOIN employees e ON e.id = lr.employee_id
         JOIN users u ON u.id = e.user_id
         JOIN leave_types lt ON lt.id = lr.leave_type_id
         ${where}`,
        values,
      ),
      query<LeaveRequestWithDetails>(
        `SELECT lr.*, u.full_name AS employee_name, e.employee_code, e.user_id AS employee_user_id,
                e.department AS employee_department,
                u.email AS employee_email, lt.name AS leave_type_name, lt.code AS leave_type_code,
                lt.is_paid, lt.annual_quota_days, ru.full_name AS reviewer_name
         FROM leave_requests lr
         JOIN employees e ON e.id = lr.employee_id
         JOIN users u ON u.id = e.user_id
         JOIN leave_types lt ON lt.id = lr.leave_type_id
         LEFT JOIN users ru ON ru.id = lr.reviewed_by
         ${where}
         ORDER BY lr.created_at DESC
         LIMIT $${idx++} OFFSET $${idx++}`,
        [...values, filters.limit, offset],
      ),
    ]);
    return { requests: listRes.rows, total: Number(countRes.rows[0]?.count ?? 0) };
  },

  async findLeaveRequestById(id: string, client?: PoolClient): Promise<LeaveRequestWithDetails | null> {
    const { rows } = await runQuery<LeaveRequestWithDetails>(
      client,
      `SELECT lr.*, u.full_name AS employee_name, e.employee_code, e.user_id AS employee_user_id,
              e.department AS employee_department,
              u.email AS employee_email, lt.name AS leave_type_name, lt.code AS leave_type_code,
              lt.is_paid, lt.annual_quota_days, ru.full_name AS reviewer_name
       FROM leave_requests lr
       JOIN employees e ON e.id = lr.employee_id
       JOIN users u ON u.id = e.user_id
       JOIN leave_types lt ON lt.id = lr.leave_type_id
       LEFT JOIN users ru ON ru.id = lr.reviewed_by
       WHERE lr.id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ?? null;
  },

  async hasOverlappingLeave(
    client: PoolClient,
    employeeId: string,
    startDate: string,
    endDate: string,
  ): Promise<boolean> {
    const { rowCount } = await client.query(
      `SELECT 1 FROM leave_requests
       WHERE employee_id = $1 AND status IN ('pending','approved')
         AND start_date <= $3::date AND end_date >= $2::date
       LIMIT 1`,
      [employeeId, startDate, endDate],
    );
    return Boolean(rowCount);
  },

  async createLeaveRequest(
    client: PoolClient,
    input: {
      employeeId: string;
      leaveTypeId: string;
      startDate: string;
      endDate: string;
      totalDays: number;
      isPartialDay?: boolean;
      partialHours?: number | null;
      reason: string;
      attachmentUrl?: string | null;
    },
  ): Promise<LeaveRequestRecord> {
    const { rows } = await client.query<LeaveRequestRecord>(
      `INSERT INTO leave_requests
         (employee_id, leave_type_id, start_date, end_date, total_days,
          is_partial_day, partial_hours, reason, attachment_url)
       VALUES ($1,$2,$3::date,$4::date,$5,$6,$7,$8,$9) RETURNING *`,
      [
        input.employeeId,
        input.leaveTypeId,
        input.startDate,
        input.endDate,
        input.totalDays,
        input.isPartialDay ?? false,
        input.partialHours ?? null,
        input.reason,
        input.attachmentUrl ?? null,
      ],
    );
    return rows[0];
  },

  async updateLeaveRequestStatus(
    client: PoolClient,
    id: string,
    input: {
      status: "pending" | "approved" | "rejected" | "cancelled";
      reviewedBy?: string | null;
      decisionNote?: string | null;
    },
  ): Promise<LeaveRequestRecord | null> {
    const { rows } = await client.query<LeaveRequestRecord>(
      `UPDATE leave_requests SET
         status = $2::varchar,
         reviewed_by = COALESCE($3, reviewed_by),
         reviewed_at = CASE WHEN $2::varchar IN ('approved','rejected') THEN NOW() ELSE reviewed_at END,
         decision_note = COALESCE($4, decision_note),
         updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id, input.status, input.reviewedBy ?? null, input.decisionNote ?? null],
    );
    return rows[0] ?? null;
  },

  async listApprovedLeavesForEmployeeInRange(
    employeeId: string,
    start: string,
    end: string,
    client?: PoolClient,
  ): Promise<
    Array<{
      id: string;
      leave_type_id: string;
      leave_type_name: string;
      is_paid: boolean;
      start_date: string;
      end_date: string;
      total_days: string;
      is_partial_day: boolean;
      partial_hours: string | null;
    }>
  > {
    const { rows } = await runQuery<{
      id: string;
      leave_type_id: string;
      leave_type_name: string;
      is_paid: boolean;
      start_date: string;
      end_date: string;
      total_days: string;
      is_partial_day: boolean;
      partial_hours: string | null;
    }>(
      client,
      `SELECT lr.id, lr.leave_type_id, lt.name AS leave_type_name, lt.is_paid,
              lr.start_date, lr.end_date, lr.total_days, lr.is_partial_day, lr.partial_hours
       FROM leave_requests lr
       JOIN leave_types lt ON lt.id = lr.leave_type_id
       WHERE lr.employee_id = $1 AND lr.status = 'approved'
         AND lr.start_date <= $3::date AND lr.end_date >= $2::date
       ORDER BY lr.start_date ASC`,
      [employeeId, start, end],
    );
    return rows;
  },

  /* ------------------------- Shift exchanges -------------------------- */
  async listShiftExchanges(filters: {
    employeeId?: string;
    status?: string;
    page: number;
    limit: number;
  }): Promise<{ requests: ShiftExchangeWithDetails[]; total: number }> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;
    if (filters.employeeId) {
      conditions.push(`(ser.requester_employee_id = $${idx} OR ser.target_employee_id = $${idx})`);
      values.push(filters.employeeId);
      idx++;
    }
    if (filters.status) {
      conditions.push(`ser.status = $${idx++}`);
      values.push(filters.status);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const offset = (filters.page - 1) * filters.limit;
    const [countRes, listRes] = await Promise.all([
      query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM shift_exchange_requests ser ${where}`,
        values,
      ),
      query<ShiftExchangeWithDetails>(
        `${SHIFT_EXCHANGE_SELECT}
         ${where}
         ORDER BY ser.created_at DESC
         LIMIT $${idx++} OFFSET $${idx++}`,
        [...values, filters.limit, offset],
      ),
    ]);
    return { requests: listRes.rows, total: Number(countRes.rows[0]?.count ?? 0) };
  },

  async findShiftExchangeById(id: string, client?: PoolClient): Promise<ShiftExchangeWithDetails | null> {
    const { rows } = await runQuery<ShiftExchangeWithDetails>(
      client,
      `${SHIFT_EXCHANGE_SELECT}
       WHERE ser.id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ?? null;
  },

  async createShiftExchange(
    client: PoolClient,
    input: {
      requesterEmployeeId: string;
      requesterScheduleId?: string | null;
      targetEmployeeId: string;
      targetScheduleId?: string | null;
      workDate: string;
      requesterShiftId: string | null;
      targetShiftId: string | null;
      requesterShiftName: string;
      targetShiftName: string;
      requesterEmploymentType: string;
      targetEmploymentType: string;
      requesterScheduledStart: string;
      requesterScheduledEnd: string;
      targetScheduledStart: string;
      targetScheduledEnd: string;
      requesterBreakMinutes: number;
      targetBreakMinutes: number;
      requesterCrossesMidnight: boolean;
      targetCrossesMidnight: boolean;
      requesterNote?: string | null;
    },
  ): Promise<ShiftExchangeRecord> {
    const { rows } = await client.query<ShiftExchangeRecord>(
      `INSERT INTO shift_exchange_requests
         (requester_employee_id, requester_schedule_id, target_employee_id, target_schedule_id,
          work_date, requester_shift_id, target_shift_id, requester_shift_name, target_shift_name,
          requester_employment_type, target_employment_type,
          requester_scheduled_start, requester_scheduled_end,
          target_scheduled_start, target_scheduled_end,
          requester_break_minutes, target_break_minutes,
          requester_crosses_midnight, target_crosses_midnight,
          requester_note)
       VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       RETURNING *`,
      [
        input.requesterEmployeeId,
        input.requesterScheduleId ?? null,
        input.targetEmployeeId,
        input.targetScheduleId ?? null,
        input.workDate,
        input.requesterShiftId,
        input.targetShiftId,
        input.requesterShiftName,
        input.targetShiftName,
        input.requesterEmploymentType,
        input.targetEmploymentType,
        input.requesterScheduledStart,
        input.requesterScheduledEnd,
        input.targetScheduledStart,
        input.targetScheduledEnd,
        input.requesterBreakMinutes,
        input.targetBreakMinutes,
        input.requesterCrossesMidnight,
        input.targetCrossesMidnight,
        input.requesterNote ?? null,
      ],
    );
    return rows[0];
  },

  async updateShiftExchange(
    client: PoolClient,
    id: string,
    input: {
      status?: ShiftExchangeRecord["status"];
      targetNote?: string | null;
      approverNote?: string | null;
      targetRespondedAt?: boolean;
      approverId?: string | null;
      approverDecidedAt?: boolean;
    },
  ): Promise<ShiftExchangeRecord | null> {
    const { rows } = await client.query<ShiftExchangeRecord>(
      `UPDATE shift_exchange_requests SET
         status = COALESCE($2, status),
         target_note = COALESCE($3, target_note),
         approver_note = COALESCE($4, approver_note),
         target_responded_at = CASE WHEN $5 THEN NOW() ELSE target_responded_at END,
         approver_id = COALESCE($6, approver_id),
         approver_decided_at = CASE WHEN $7 THEN NOW() ELSE approver_decided_at END,
         updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [
        id,
        input.status ?? null,
        input.targetNote ?? null,
        input.approverNote ?? null,
        input.targetRespondedAt ?? false,
        input.approverId ?? null,
        input.approverDecidedAt ?? false,
      ],
    );
    return rows[0] ?? null;
  },

  async findShiftExchangeForUpdate(client: PoolClient, id: string): Promise<ShiftExchangeRecord | null> {
    const { rows } = await client.query<ShiftExchangeRecord>(
      "SELECT * FROM shift_exchange_requests WHERE id = $1 FOR UPDATE",
      [id],
    );
    return rows[0] ?? null;
  },

  async revokeShiftTokens(
    client: PoolClient,
    requestId: string,
    recipientType?: "target" | "approver",
  ): Promise<void> {
    if (recipientType) {
      await client.query(
        `UPDATE shift_exchange_tokens SET revoked_at = NOW()
         WHERE request_id = $1 AND recipient_type = $2 AND used_at IS NULL AND revoked_at IS NULL`,
        [requestId, recipientType],
      );
    } else {
      await client.query(
        `UPDATE shift_exchange_tokens SET revoked_at = NOW()
         WHERE request_id = $1 AND used_at IS NULL AND revoked_at IS NULL`,
        [requestId],
      );
    }
  },

  async insertShiftToken(
    client: PoolClient,
    input: {
      requestId: string;
      recipientType: "target" | "approver";
      recipientUserId: string;
      recipientEmail: string;
      tokenHash: string;
      expiresAt: string;
    },
  ): Promise<ShiftExchangeTokenRecord> {
    const { rows } = await client.query<ShiftExchangeTokenRecord>(
      `INSERT INTO shift_exchange_tokens
         (request_id, recipient_type, recipient_user_id, recipient_email, token_hash, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [
        input.requestId,
        input.recipientType,
        input.recipientUserId,
        input.recipientEmail,
        input.tokenHash,
        input.expiresAt,
      ],
    );
    return rows[0];
  },

  async findShiftTokenByHash(tokenHash: string): Promise<ShiftExchangeTokenWithRequest | null> {
    const { rows } = await query<ShiftExchangeTokenWithRequest>(
      `SELECT t.*, ser.status AS request_status
       FROM shift_exchange_tokens t
       JOIN shift_exchange_requests ser ON ser.id = t.request_id
       WHERE t.token_hash = $1
       LIMIT 1`,
      [tokenHash],
    );
    return rows[0] ?? null;
  },

  async findShiftTokenForUpdate(
    client: PoolClient,
    tokenHash: string,
  ): Promise<ShiftExchangeTokenWithRequest | null> {
    const { rows } = await client.query<ShiftExchangeTokenWithRequest>(
      `SELECT t.*, ser.status AS request_status
       FROM shift_exchange_tokens t
       JOIN shift_exchange_requests ser ON ser.id = t.request_id
       WHERE t.token_hash = $1
       FOR UPDATE OF t`,
      [tokenHash],
    );
    return rows[0] ?? null;
  },

  async findShiftTokenById(
    id: string,
    client?: PoolClient,
  ): Promise<ShiftExchangeTokenRecord | null> {
    const { rows } = await runQuery<ShiftExchangeTokenRecord>(
      client,
      "SELECT * FROM shift_exchange_tokens WHERE id = $1 LIMIT 1",
      [id],
    );
    return rows[0] ?? null;
  },

  async markShiftTokenUsed(client: PoolClient, tokenId: string): Promise<void> {
    await client.query("UPDATE shift_exchange_tokens SET used_at = NOW() WHERE id = $1", [tokenId]);
  },

  async revokeShiftTokenById(client: PoolClient, tokenId: string): Promise<void> {
    await client.query("UPDATE shift_exchange_tokens SET revoked_at = NOW() WHERE id = $1", [tokenId]);
  },
};
