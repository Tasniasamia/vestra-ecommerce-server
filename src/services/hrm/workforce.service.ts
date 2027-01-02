import type { PoolClient } from "pg";
import { withTransaction } from "../../config/db";
import { HrmEmployeeModel } from "../../models/hrm/employee.model";
import {
  HrmWorkforceModel,
  type AttendanceRecord,
  type AttendanceWithDetails,
  type HolidayRecord,
  type LeaveTypeRecord,
  type ScheduleRecord,
  type ScheduleStatus,
  type ScheduleWithDetails,
  type ShiftRecord,
  type SpecialWorkingDayRecord,
} from "../../models/hrm/workforce.model";
import { HrmAuditService } from "./audit.service";
import { HrmNotificationService } from "./notification.service";
import { isUniqueViolation } from "./helpers";
import type {
  BulkScheduleInput,
  CreateAttendanceInput,
  CreateHolidayInput,
  CreateScheduleInput,
  CreateShiftInput,
  UpdateAttendanceInput,
  UpdateHolidayInput,
  UpdateLeaveTypeInput,
  CreateLeaveTypeInput,
  CreateSpecialWorkingDayInput,
  UpdateEmployeeInput,
  UpdateSpecialWorkingDayInput,
} from "../../validators/hrm.validator";
import { AppError } from "../../utils/AppError";
import {
  addDays,
  dhakaLocalToIso,
  eachDate,
  formatTimeForDb,
  todayDhaka,
} from "../../utils/hrm-date";
import type { HrmEmployeeRecord } from "../../types";
import {
  buildEffectiveScheduleWindow,
  buildWorkConfigFromEmployee,
  getExpectedScheduleFromCalendarDay,
  isActiveScheduleStatus,
  isEmployeeEligibleOnDate,
  resolveScheduleCalendar,
  resolveScheduleForDate,
  type ResolvedSchedule,
} from "./schedule-resolver";

interface Actor {
  userId: string;
  email: string;
  employeeId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

function actorAudit(actor: Actor) {
  return {
    actorUserId: actor.userId,
    actorEmployeeId: actor.employeeId ?? null,
    actorEmail: actor.email,
    ipAddress: actor.ipAddress ?? null,
    userAgent: actor.userAgent ?? null,
  };
}

function computeScheduleWindow(shift: ShiftRecord, workDate: string, crossesOverride?: boolean) {
  const start = formatTimeForDb(shift.start_time);
  const end = formatTimeForDb(shift.end_time);
  const crosses = crossesOverride ?? Boolean(shift.crosses_midnight);
  if (!crosses && end <= start) {
    throw new AppError("Shift end time must be after start time unless it crosses midnight.", 400);
  }
  return {
    scheduledStart: dhakaLocalToIso(workDate, start, false),
    scheduledEnd: dhakaLocalToIso(workDate, end, crosses),
  };
}

export interface AttendanceMetrics {
  status: AttendanceRecord["status"];
  lateMinutes: number;
  earlyLeaveMinutes: number;
  overtimeMinutes: number;
  workedMinutes: number;
  lateSeconds: number;
  earlyLeaveSeconds: number;
  overtimeSeconds: number;
  workedSeconds: number;
}

interface MetricsSchedule {
  scheduled_start: string;
  scheduled_end: string;
  break_minutes: number;
}

export function computeAttendanceMetrics(input: {
  clockInAt: string;
  clockOutAt: string | null;
  schedule: MetricsSchedule | null;
}): AttendanceMetrics {
  const clockInMs = new Date(input.clockInAt).getTime();
  const clockOutMs = input.clockOutAt ? new Date(input.clockOutAt).getTime() : null;
  if (Number.isNaN(clockInMs)) throw new AppError("Invalid clock-in time.", 400);
  if (clockOutMs !== null && (Number.isNaN(clockOutMs) || clockOutMs <= clockInMs)) {
    throw new AppError("Clock-out time must be after clock-in time.", 400);
  }

  const rawWorkedSeconds = clockOutMs !== null ? Math.floor((clockOutMs - clockInMs) / 1000) : 0;

  if (!input.schedule) {
    const workedSeconds = Math.max(0, rawWorkedSeconds);
    const workedMinutes = Math.floor(workedSeconds / 60);
    let status: AttendanceRecord["status"] = "present";
    if (clockOutMs !== null && workedMinutes < 240) status = "half_day";
    return {
      status,
      lateMinutes: 0,
      earlyLeaveMinutes: 0,
      overtimeMinutes: 0,
      workedMinutes,
      lateSeconds: 0,
      earlyLeaveSeconds: 0,
      overtimeSeconds: 0,
      workedSeconds,
    };
  }

  const shift = input.schedule;
  const startMs = new Date(shift.scheduled_start).getTime();
  const endMs = new Date(shift.scheduled_end).getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
    throw new AppError("Schedule has invalid start/end times.", 500);
  }

  // Zero-grace lateness: any clock-in after the exact scheduled start records
  // the real late duration in seconds (and whole minutes for reporting).
  const lateSeconds = Math.max(0, Math.floor((clockInMs - startMs) / 1000));
  const earlyLeaveSeconds =
    clockOutMs !== null ? Math.max(0, Math.floor((endMs - clockOutMs) / 1000)) : 0;
  const overtimeSeconds =
    clockOutMs !== null ? Math.max(0, Math.floor((clockOutMs - endMs) / 1000)) : 0;

  let workedSeconds = 0;
  if (clockOutMs !== null) {
    const shiftDuration = Math.floor((endMs - startMs) / 1000);
    const scheduledWorked = Math.max(0, rawWorkedSeconds);
    const breakSeconds = Math.min(
      scheduledWorked,
      Math.max(0, Number(shift.break_minutes) || 0) * 60,
    );
    workedSeconds = Math.max(0, scheduledWorked - breakSeconds);
    if (shiftDuration <= 0) workedSeconds = 0;
  }

  const isLate = lateSeconds > 0;
  const isEarly = clockOutMs !== null && earlyLeaveSeconds > 0;

  let status: AttendanceRecord["status"];
  if (clockOutMs !== null) {
    const shiftMinusBreakSeconds = Math.max(
      1,
      Math.floor((endMs - startMs) / 1000) - (Number(shift.break_minutes) || 0) * 60,
    );
    if (workedSeconds < shiftMinusBreakSeconds * 0.5) {
      status = "half_day";
    } else if (isLate && isEarly) status = "late_and_early";
    else if (isLate) status = "late";
    else if (isEarly) status = "early_leave";
    else status = "present";
  } else {
    status = isLate ? "late" : "present";
  }

  return {
    status,
    lateMinutes: Math.floor(lateSeconds / 60),
    earlyLeaveMinutes: Math.floor(earlyLeaveSeconds / 60),
    overtimeMinutes: Math.floor(overtimeSeconds / 60),
    workedMinutes: Math.floor(workedSeconds / 60),
    lateSeconds,
    earlyLeaveSeconds,
    overtimeSeconds,
    workedSeconds,
  };
}

function asMetricsSchedule(schedule: ResolvedSchedule | ScheduleWithDetails | null): MetricsSchedule | null {
  if (!schedule) return null;
  if ("scheduledStart" in schedule) {
    return {
      scheduled_start: schedule.scheduledStart,
      scheduled_end: schedule.scheduledEnd,
      break_minutes: schedule.breakMinutes,
    };
  }
  return {
    scheduled_start: schedule.scheduled_start,
    scheduled_end: schedule.scheduled_end,
    break_minutes: Number(schedule.break_minutes) || 0,
  };
}

/**
 * Effective schedule window for an employee on a date, honouring enabled
 * custom schedule times/break and falling back to the selected shift template.
 */
async function resolveScheduleWindowForEmployee(
  client: PoolClient,
  employee: HrmEmployeeRecord,
  shift: ShiftRecord | null,
  workDate: string,
): Promise<{
  scheduledStart: string;
  scheduledEnd: string;
  shiftId: string | null;
  breakMinutes: number;
}> {
  const config = buildWorkConfigFromEmployee(employee, shift);
  const window = buildEffectiveScheduleWindow(config, workDate);
  if (window) {
    return {
      scheduledStart: window.scheduledStart,
      scheduledEnd: window.scheduledEnd,
      shiftId: window.shiftId,
      breakMinutes: window.breakMinutes,
    };
  }
  if (shift) {
    const { scheduledStart, scheduledEnd } = computeScheduleWindow(shift, workDate);
    return {
      scheduledStart,
      scheduledEnd,
      shiftId: shift.id,
      breakMinutes: Number(shift.break_minutes) || 0,
    };
  }
  throw new AppError(
    "This employee has no assigned shift or enabled custom schedule time for this date.",
    400,
  );
}

async function findScheduleForAttendance(
  employeeId: string,
  workDate: string,
  client: PoolClient,
): Promise<ResolvedSchedule | null> {
  const employee = await HrmEmployeeModel.findById(employeeId, client);
  if (!employee) return null;
  return resolveScheduleForDate(employee, workDate, client);
}

/**
 * Derive the recorded schedule outcome for a completed workday from the
 * existing attendance record. Attendance is never modified here.
 */
function deriveScheduleOutcomeStatus(
  scheduledEndIso: string,
  attendance: AttendanceRecord | null,
): "worked" | "attempt" | "absent" {
  if (!attendance) return "absent";
  if (attendance.status === "absent") return "absent";
  if (!attendance.clock_out_at) return "attempt";
  const endMs = new Date(scheduledEndIso).getTime();
  const outMs = new Date(attendance.clock_out_at).getTime();
  if (!Number.isFinite(endMs) || !Number.isFinite(outMs)) return "attempt";
  return outMs >= endMs ? "worked" : "attempt";
}

/**
 * Keep an already-persisted schedule row (confirmed exchange row or legacy
 * explicit row) in sync with an attendance change. Never creates rows.
 */
async function syncExistingScheduleStatus(
  client: PoolClient,
  employeeId: string,
  workDate: string,
  attendance: AttendanceRecord | null,
): Promise<ScheduleStatus | null> {
  const row = await HrmWorkforceModel.findActiveScheduleRowForEmployeeDate(
    employeeId,
    workDate,
    client,
  );
  if (!row) return null;
  if (!["assigned", "worked", "attempt", "absent"].includes(row.status)) return row.status;
  const today = todayDhaka();
  let nextStatus: ScheduleStatus;
  if (!attendance) {
    // Attendance removed on a completed past workday: the recorded outcome is
    // absent. Future/today assignments keep their current status.
    if (workDate >= today) return row.status;
    nextStatus = "absent";
  } else if (attendance.status === "absent") {
    nextStatus = "absent";
  } else if (attendance.clock_out_at) {
    const endMs = new Date(row.scheduled_end).getTime();
    const outMs = new Date(attendance.clock_out_at).getTime();
    nextStatus =
      Number.isFinite(endMs) && Number.isFinite(outMs) && outMs >= endMs ? "worked" : "attempt";
  } else if (workDate >= today) {
    // Clocked in but not yet clocked out: keep active assignment until close.
    return row.status;
  } else {
    nextStatus = "attempt";
  }

  if (nextStatus !== row.status) {
    await HrmWorkforceModel.updateScheduleStatus(client, row.id, nextStatus);
  }
  return nextStatus;
}

/* ---------------------- Schedule & attendance automation ------------------ */

const AUTO_CLOCK_OUT_GRACE_MS = 60_000;

function dateKey(value: unknown): string {
  return String(value ?? "").slice(0, 10);
}

function isEmployedOnDate(employee: HrmEmployeeRecord, date: string): boolean {
  if (!isEmployeeEligibleOnDate(employee, date)) return false;
  if (employee.status === "terminated" && !employee.termination_date) return false;
  return true;
}

interface ScheduleDateEmployeeResult {
  created: number;
  updated: number;
  linked: number;
  pending: boolean;
}

/**
 * Record one employee's completed-date schedule outcome without ever touching
 * attendance timestamps/status:
 *  - confirmed exchange row (status assigned) is finalized in place;
 *  - legacy pre-generated assigned row is finalized without changing timings;
 *  - otherwise a new row is created from the recurring pattern only when the
 *    date expects work (not off-day/holiday/full-day leave/outside employment);
 *  - finalized rows and cancelled/swapped exceptions are preserved.
 * Overnight shifts whose scheduled end is still in the future are skipped and
 * retried on the next job tick.
 */
async function processScheduleDateForEmployee(
  client: PoolClient,
  employee: HrmEmployeeRecord,
  workDate: string,
  now: Date,
): Promise<ScheduleDateEmployeeResult> {
  const result: ScheduleDateEmployeeResult = {
    created: 0,
    updated: 0,
    linked: 0,
    pending: false,
  };
  if (!isEmployedOnDate(employee, workDate)) return result;

  const rows = await HrmWorkforceModel.listEmployeeScheduleRowsInRange(
    employee.id,
    workDate,
    workDate,
    client,
  );
  const attendance = await HrmWorkforceModel.findAttendanceByEmployeeDate(
    employee.id,
    workDate,
    client,
  );
  const exchangeRow = rows.find(
    (row) => Boolean(row.shift_exchange_request_id) && isActiveScheduleStatus(row.status),
  );
  const legacyActiveRow = rows.find(
    (row) => !row.shift_exchange_request_id && isActiveScheduleStatus(row.status),
  );
  const targetRow = exchangeRow ?? legacyActiveRow ?? null;

  if (targetRow) {
    if (targetRow.status === "assigned") {
      if (new Date(targetRow.scheduled_end).getTime() > now.getTime()) {
        result.pending = true;
        return result;
      }
      const nextStatus = deriveScheduleOutcomeStatus(targetRow.scheduled_end, attendance);
      await HrmWorkforceModel.updateScheduleStatus(client, targetRow.id, nextStatus);
      result.updated += 1;
    }
    if (attendance && targetRow.status !== "completed") {
      const linked = await HrmWorkforceModel.linkAttendanceToSchedule(
        client,
        attendance.id,
        targetRow.id,
      );
      if (linked) result.linked += 1;
    }
    return result;
  }

  // No active row: cancelled/swapped legacy rows are explicit exceptions and
  // must not be replaced by a generated record.
  if (rows.length > 0) return result;

  const calendar = await resolveScheduleCalendar(employee, workDate, workDate, client);
  const day = calendar.byDate.get(workDate) ?? null;
  const expected = getExpectedScheduleFromCalendarDay(day);
  if (!expected || expected.scheduleId) return result;
  if (expected.source !== "weekly_pattern") return result;
  if (new Date(expected.scheduledEnd).getTime() > now.getTime()) {
    result.pending = true;
    return result;
  }

  const nextStatus = deriveScheduleOutcomeStatus(expected.scheduledEnd, attendance);
  const inserted = await HrmWorkforceModel.insertSchedule(client, {
    employeeId: employee.id,
    shiftId: expected.shiftId,
    workDate,
    scheduledStart: expected.scheduledStart,
    scheduledEnd: expected.scheduledEnd,
    status: nextStatus,
    createdBy: null,
    breakMinutes: expected.breakMinutes,
    crossesMidnight: expected.crossesMidnight,
  });
  if (inserted) {
    result.created += 1;
    if (attendance) {
      const linked = await HrmWorkforceModel.linkAttendanceToSchedule(
        client,
        attendance.id,
        inserted.id,
      );
      if (linked) result.linked += 1;
    }
  } else {
    // Another worker inserted the row first; just associate attendance.
    const raced = await HrmWorkforceModel.findActiveScheduleRowForEmployeeDate(
      employee.id,
      workDate,
      client,
    );
    if (raced && attendance && raced.status !== "completed") {
      const linked = await HrmWorkforceModel.linkAttendanceToSchedule(
        client,
        attendance.id,
        raced.id,
      );
      if (linked) result.linked += 1;
    }
  }
  return result;
}

export const HrmWorkforceService = {
  /* ------------------------------- Shifts ------------------------------- */
  async listShifts(activeOnly = false) {
    return HrmWorkforceModel.listShifts(activeOnly);
  },

  /* ------------------------ Server-side automation ---------------------- */

  /**
   * Daily post-day schedule job. Processes completed calendar dates only:
   * yesterday plus any failed/processing dates and any dates since the last
   * completed run (never mass-backfills history on first run). Each
   * employee/date is idempotent and overnight shifts are retried once their
   * scheduled end has passed.
   */
  async runDailyScheduleRecordJob(now: Date = new Date()) {
    const today = todayDhaka(now);
    const yesterday = addDays(today, -1);
    const runs = await HrmWorkforceModel.listDailyScheduleRuns();
    const completedDates = new Set(
      runs
        .filter((run) => run.status === "completed")
        .map((run) => dateKey(run.work_date))
        .filter((date) => date < today),
    );
    const sortedCompleted = Array.from(completedDates).sort();
    const lastCompleted = sortedCompleted.length
      ? sortedCompleted[sortedCompleted.length - 1]
      : null;

    const candidateSet = new Set<string>([yesterday]);
    for (const run of runs) {
      const date = dateKey(run.work_date);
      if (run.status !== "completed" && date < today) candidateSet.add(date);
    }
    if (lastCompleted && lastCompleted < yesterday) {
      for (const date of eachDate(addDays(lastCompleted, 1), yesterday)) {
        if (date < today) candidateSet.add(date);
      }
    }
    const dates = Array.from(candidateSet)
      .filter((date) => date < today && !completedDates.has(date))
      .sort();

    const details: Array<{
      work_date: string;
      status: "processing" | "completed" | "failed";
      employees_processed: number;
      records_created: number;
      records_updated: number;
      attendance_linked: number;
      pending: number;
      failed: number;
    }> = [];
    let totalCreated = 0;
    let totalUpdated = 0;
    let totalLinked = 0;

    for (const workDate of dates) {
      await HrmWorkforceModel.claimDailyScheduleRun(workDate);
      const employees = await HrmEmployeeModel.listAllForDailySchedule();
      let processed = 0;
      let created = 0;
      let updated = 0;
      let linked = 0;
      let pending = 0;
      const errors: string[] = [];

      for (const employee of employees) {
        try {
          const result = await withTransaction((client) =>
            processScheduleDateForEmployee(client, employee, workDate, now),
          );
          processed += 1;
          created += result.created;
          updated += result.updated;
          linked += result.linked;
          if (result.pending) pending += 1;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          errors.push(`${employee.id}: ${message}`);
          console.error(
            `[HRM scheduler] daily record failed for employee ${employee.id} on ${workDate}:`,
            message,
          );
        }
      }

      const status: "processing" | "completed" | "failed" =
        errors.length > 0 ? "failed" : pending > 0 ? "processing" : "completed";
      const lastError =
        errors.length > 0
          ? errors.join("; ").slice(0, 4000)
          : pending > 0
            ? `Waiting for ${pending} scheduled shift(s) to end.`
            : null;
      await HrmWorkforceModel.finishDailyScheduleRun(workDate, {
        status,
        employeesProcessed: processed,
        recordsCreated: created,
        recordsUpdated: updated,
        attendanceLinked: linked,
        lastError,
      });
      totalCreated += created;
      totalUpdated += updated;
      totalLinked += linked;
      details.push({
        work_date: workDate,
        status,
        employees_processed: processed,
        records_created: created,
        records_updated: updated,
        attendance_linked: linked,
        pending,
        failed: errors.length,
      });
    }

    return {
      dates_processed: dates.length,
      records_created: totalCreated,
      records_updated: totalUpdated,
      attendance_linked: totalLinked,
      details,
    };
  },

  /**
   * Server-side automatic clock-out. Any attendance record still open one
   * minute after its effective scheduled end (custom end when enabled, else
   * the shift end) is closed at the due timestamp (scheduledEnd + 60s).
   *
   * - Only records with a real clock-in are processed; no attendance is
   *   fabricated for absent employees.
   * - Metrics are computed from the real clock-in time to the due timestamp,
   *   so a late arrival or early departure is not turned into a full shift.
   * - Overtime is forced to zero: auto clock-out never earns overtime credit.
   * - The database update is guarded by clock_out_at IS NULL, so manual
   *   clock-outs and concurrent runs can never be overwritten or duplicated.
   */
  async runAutoClockOutJob(now: Date = new Date()) {
    const openRecords = await HrmWorkforceModel.listOpenAttendance();
    const nowMs = now.getTime();
    const clockedOutIds: string[] = [];
    for (const record of openRecords) {
      try {
        const employee = await HrmEmployeeModel.findById(record.employee_id);
        let schedule: ResolvedSchedule | null = null;
        if (employee) {
          schedule = await resolveScheduleForDate(
            employee,
            dateKey(record.work_date),
          );
        }
        let metricsSchedule = asMetricsSchedule(schedule);
        let scheduledEnd: string | null = schedule?.scheduledEnd ?? null;
        if (!metricsSchedule && record.schedule_id) {
          const row = await HrmWorkforceModel.findScheduleById(record.schedule_id);
          if (row) {
            metricsSchedule = asMetricsSchedule(row);
            scheduledEnd = row.scheduled_end;
          }
        }
        if (!scheduledEnd || !metricsSchedule) continue;

        const scheduledEndMs = new Date(scheduledEnd).getTime();
        if (!Number.isFinite(scheduledEndMs)) continue;
        const clockInMs = new Date(record.clock_in_at).getTime();
        if (!Number.isFinite(clockInMs)) continue;

        let dueMs = scheduledEndMs + AUTO_CLOCK_OUT_GRACE_MS;
        // Edge case: a clock-in recorded after the scheduled end + grace is
        // closed one minute after that clock-in instead of instantly.
        if (dueMs <= clockInMs) dueMs = clockInMs + AUTO_CLOCK_OUT_GRACE_MS;
        if (nowMs < dueMs) continue;

        const clockOutAt = new Date(dueMs).toISOString();
        const computed = computeAttendanceMetrics({
          clockInAt: record.clock_in_at,
          clockOutAt,
          schedule: metricsSchedule,
        });
        if (new Date(clockOutAt).getTime() <= clockInMs) continue;

        await withTransaction(async (client) => {
          const updated = await HrmWorkforceModel.autoClockOutAttendance(client, record.id, {
            clockOutAt,
            status: computed.status,
            lateMinutes: computed.lateMinutes,
            earlyLeaveMinutes: computed.earlyLeaveMinutes,
            // Auto clock-out must not credit overtime (including the 60s
            // grace beyond scheduled end or a delayed scheduler tick).
            overtimeMinutes: 0,
            workedMinutes: computed.workedMinutes,
            lateSeconds: computed.lateSeconds,
            earlyLeaveSeconds: computed.earlyLeaveSeconds,
            overtimeSeconds: 0,
            workedSeconds: computed.workedSeconds,
          });
          if (!updated) return;
          await syncExistingScheduleStatus(
            client,
            record.employee_id,
            dateKey(record.work_date),
            updated,
          );
          await HrmAuditService.record(
            {
              actorUserId: null,
              actorEmployeeId: record.employee_id,
              actorName: "System (auto clock-out)",
              action: "attendance.auto_clock_out",
              entityType: "attendance",
              entityId: record.id,
              oldValues: record,
              newValues: updated,
              metadata: {
                scheduled_end: scheduledEnd,
                auto_clock_out_due_at: new Date(scheduledEndMs + AUTO_CLOCK_OUT_GRACE_MS).toISOString(),
                clock_out_recorded_at: clockOutAt,
                schedule_source: schedule?.source ?? "explicit",
                overtime_credited: false,
              },
            },
            client,
          );
          clockedOutIds.push(record.id);
        });
      } catch (err) {
        console.error(
          `[HRM scheduler] auto clock-out failed for attendance ${record.id}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
    return { open_checked: openRecords.length, auto_clocked_out: clockedOutIds.length, ids: clockedOutIds };
  },

  /** One automation tick: auto clock-out first, then the daily post-day job. */
  async runAutomationTick(now: Date = new Date()) {
    const clockOutResult = await this.runAutoClockOutJob(now);
    const scheduleResult = await this.runDailyScheduleRecordJob(now);
    return { auto_clock_out: clockOutResult, schedules: scheduleResult };
  },

  async createShift(input: CreateShiftInput, actor: Actor) {
    const startTime = formatTimeForDb(input.start_time);
    const endTime = formatTimeForDb(input.end_time);
    const crossesMidnight = input.crosses_midnight ?? endTime <= startTime;
    if (!crossesMidnight && endTime <= startTime) {
      throw new AppError("Shift end time must be after start time unless it crosses midnight.", 400);
    }
    const shift = await withTransaction(async (client) => {
      const created = await HrmWorkforceModel.createShift(client, {
        name: input.name,
        startTime,
        endTime,
        crossesMidnight,
        breakMinutes: input.break_minutes,
        graceLateMinutes: input.grace_late_minutes,
        graceEarlyMinutes: input.grace_early_minutes,
        createdBy: actor.userId,
      });
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "shift.created",
          entityType: "shift",
          entityId: created.id,
          newValues: created,
        },
        client,
      );
      return created;
    });
    return shift;
  },

  async deleteShift(id: string, actor: Actor) {
    return withTransaction(async (client) => {
      const existingRes = await client.query<ShiftRecord>(
        "SELECT * FROM shifts WHERE id = $1 FOR UPDATE",
        [id],
      );
      const existing = existingRes.rows[0];
      if (!existing) throw new AppError("Shift not found.", 404);

      const refs = await client.query<{ schedule_refs: number; employee_refs: number }>(
        `SELECT
           (SELECT COUNT(*)::int FROM employee_schedules WHERE shift_id = $1) AS schedule_refs,
           (SELECT COUNT(*)::int FROM employees WHERE assigned_shift_id = $1) AS employee_refs`,
        [id],
      );
      const scheduleRefs = Number(refs.rows[0]?.schedule_refs ?? 0);
      const employeeRefs = Number(refs.rows[0]?.employee_refs ?? 0);

      if (scheduleRefs > 0 || employeeRefs > 0) {
        const updated = await HrmWorkforceModel.updateShift(client, id, { isActive: false });
        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "shift.deactivated",
            entityType: "shift",
            entityId: id,
            oldValues: existing,
            newValues: updated,
            metadata: { schedule_refs: scheduleRefs, employee_refs: employeeRefs },
          },
          client,
        );
        return {
          id,
          mode: "deactivated" as const,
          references: { schedules: scheduleRefs, employees: employeeRefs },
        };
      }

      await HrmWorkforceModel.deleteShift(client, id);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "shift.deleted",
          entityType: "shift",
          entityId: id,
          oldValues: existing,
        },
        client,
      );
      return { id, mode: "deleted" as const, references: { schedules: 0, employees: 0 } };
    });
  },

  async updateShift(id: string, input: Partial<CreateShiftInput>, actor: Actor) {
    return withTransaction(async (client) => {
      const existing = await HrmWorkforceModel.findShiftById(id, client);
      if (!existing) throw new AppError("Shift not found.", 404);

      const startTime = input.start_time ? formatTimeForDb(input.start_time) : formatTimeForDb(existing.start_time);
      const endTime = input.end_time ? formatTimeForDb(input.end_time) : formatTimeForDb(existing.end_time);
      let crosses = input.crosses_midnight ?? existing.crosses_midnight;
      if (input.crosses_midnight === undefined && (input.start_time || input.end_time)) {
        crosses = endTime <= startTime;
      }
      if (!crosses && endTime <= startTime) {
        throw new AppError("Shift end time must be after start time unless it crosses midnight.", 400);
      }

      const updated = await HrmWorkforceModel.updateShift(client, id, {
        name: input.name,
        startTime: input.start_time ? startTime : undefined,
        endTime: input.end_time ? endTime : undefined,
        crossesMidnight: crosses,
        breakMinutes: input.break_minutes,
        graceLateMinutes: input.grace_late_minutes,
        graceEarlyMinutes: input.grace_early_minutes,
        isActive: input.is_active,
      });
      if (!updated) throw new AppError("Shift not found.", 404);

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "shift.updated",
          entityType: "shift",
          entityId: id,
          oldValues: existing,
          newValues: updated,
        },
        client,
      );
      return updated;
    });
  },

  /* ------------------------------ Schedules ----------------------------- */
  async listSchedules(filters: {
    from?: string;
    to?: string;
    employee_id?: string;
    status?: string;
    page: number;
    limit: number;
  }) {
    // Recorded schedules only: completed past dates and confirmed exchange
    // assignments. Listing never materialises rows.
    const { schedules, total } = await HrmWorkforceModel.listSchedules({
      from: filters.from,
      to: filters.to,
      employeeId: filters.employee_id,
      status: filters.status,
      recordedOnly: true,
      today: todayDhaka(),
      page: filters.page,
      limit: filters.limit,
    });
    return {
      schedules: schedules.map((row) => ({
        ...row,
        is_derived: false,
        source: row.shift_exchange_request_id ? "exchange" : "explicit",
      })),
      total,
    };
  },

  async createSchedule(input: CreateScheduleInput, _actor: Actor) {
    void input;
    throw new AppError(
      "Manual schedule creation is disabled. Schedule records are generated automatically after each completed day, and confirmed shift exchanges create only their exchanged-date records.",
      403,
    );
  },

  async bulkSchedule(
    input: BulkScheduleInput,
    _actor: Actor,
  ): Promise<{ created: number; skipped: number; schedule_ids: string[] }> {
    void input;
    throw new AppError(
      "Bulk schedule creation is disabled. Schedule records are generated automatically after each completed day, and confirmed shift exchanges create only their exchanged-date records.",
      403,
    );
  },

  async updateSchedule(id: string, input: { shift_id?: string; work_date?: string }, actor: Actor) {
    return withTransaction(async (client) => {
      const existing = await HrmWorkforceModel.findScheduleById(id, client);
      if (!existing) throw new AppError("Schedule not found.", 404);
      if (existing.shift_exchange_request_id) {
        throw new AppError(
          "Confirmed exchange schedules are managed by the shift exchange workflow and cannot be edited.",
          409,
        );
      }
      if (existing.status !== "assigned") {
        throw new AppError("Only active legacy assigned shifts can be edited.", 400);
      }
      const shiftId = input.shift_id !== undefined ? input.shift_id : existing.shift_id;
      const workDate = input.work_date ?? String(existing.work_date).slice(0, 10);
      const employee = await HrmEmployeeModel.findById(existing.employee_id, client);
      if (!employee) throw new AppError("Employee not found.", 404);
      let shift: ShiftRecord | null = null;
      if (shiftId) {
        shift = await HrmWorkforceModel.findShiftById(shiftId, client);
        if (!shift) throw new AppError("Shift not found.", 404);
        if (!shift.is_active) throw new AppError("Selected shift is inactive.", 400);
      }
      const { scheduledStart, scheduledEnd, shiftId: effectiveShiftId } =
        await resolveScheduleWindowForEmployee(client, employee, shift, workDate);

      let updated;
      try {
        updated = await HrmWorkforceModel.updateSchedule(client, id, {
          shiftId: effectiveShiftId,
          workDate,
          scheduledStart,
          scheduledEnd,
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new AppError("This employee already has an active schedule on that date.", 409);
        }
        throw err;
      }
      if (!updated) throw new AppError("Schedule could not be updated.", 409);

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "schedule.updated",
          entityType: "schedule",
          entityId: id,
          oldValues: existing,
          newValues: updated,
        },
        client,
      );
      return updated;
    });
  },

  async cancelSchedule(id: string, actor: Actor) {
    return withTransaction(async (client) => {
      const existing = await HrmWorkforceModel.findScheduleById(id, client);
      if (!existing) throw new AppError("Schedule not found.", 404);
      if (existing.shift_exchange_request_id) {
        throw new AppError(
          "Confirmed exchange schedules are managed by the shift exchange workflow and cannot be cancelled directly.",
          409,
        );
      }
      const cancelled = await HrmWorkforceModel.cancelSchedule(client, id);
      if (!cancelled) {
        throw new AppError("Only an active legacy assigned shift can be cancelled.", 409);
      }
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "schedule.cancelled",
          entityType: "schedule",
          entityId: id,
          oldValues: existing,
          newValues: cancelled,
        },
        client,
      );
      return cancelled;
    });
  },

  /* ----------------------------- Attendance ----------------------------- */
  async listAttendance(filters: {
    from?: string;
    to?: string;
    employee_id?: string;
    status?: string;
    page: number;
    limit: number;
  }) {
    return HrmWorkforceModel.listAttendance({
      from: filters.from,
      to: filters.to,
      employeeId: filters.employee_id,
      status: filters.status,
      page: filters.page,
      limit: filters.limit,
    });
  },

  async createAttendance(input: CreateAttendanceInput, actor: Actor) {
    return withTransaction(async (client) => {
      const employee = await HrmEmployeeModel.findById(input.employee_id, client);
      if (!employee) throw new AppError("Employee not found.", 404);
      if (employee.joined_at && input.work_date < employee.joined_at) {
        throw new AppError("Attendance date cannot be before the employee's joining date.", 400);
      }
      const existing = await HrmWorkforceModel.findAttendanceByEmployeeDate(
        input.employee_id,
        input.work_date,
        client,
      );
      if (existing) {
        throw new AppError("Attendance already exists for this employee on that date.", 409);
      }

      if (input.clock_out_at) {
        const inMs = new Date(input.clock_in_at).getTime();
        const outMs = new Date(input.clock_out_at).getTime();
        if (outMs <= inMs) throw new AppError("Clock-out time must be after clock-in time.", 400);
      }

      const schedule = await findScheduleForAttendance(input.employee_id, input.work_date, client);
      const computed = computeAttendanceMetrics({
        clockInAt: input.clock_in_at,
        clockOutAt: input.clock_out_at ?? null,
        schedule: asMetricsSchedule(schedule),
      });
      const status = input.status ?? computed.status;
      const record = await HrmWorkforceModel.insertAttendance(client, {
        employeeId: input.employee_id,
        scheduleId: schedule?.scheduleId ?? null,
        workDate: input.work_date,
        clockInAt: input.clock_in_at,
        clockOutAt: input.clock_out_at ?? null,
        status,
        lateMinutes: computed.lateMinutes,
        earlyLeaveMinutes: computed.earlyLeaveMinutes,
        overtimeMinutes: computed.overtimeMinutes,
        workedMinutes: computed.workedMinutes,
        lateSeconds: computed.lateSeconds,
        earlyLeaveSeconds: computed.earlyLeaveSeconds,
        overtimeSeconds: computed.overtimeSeconds,
        workedSeconds: computed.workedSeconds,
        source: "admin",
        note: input.note ?? null,
        actorUserId: actor.userId,
      });
      await syncExistingScheduleStatus(client, input.employee_id, input.work_date, record);

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "attendance.created",
          entityType: "attendance",
          entityId: record.id,
          newValues: record,
          metadata: { employee_id: input.employee_id },
        },
        client,
      );
      return HrmWorkforceModel.findAttendanceById(record.id, client);
    });
  },

  async updateAttendance(id: string, input: UpdateAttendanceInput, actor: Actor) {
    return withTransaction(async (client) => {
      const existing = await HrmWorkforceModel.findAttendanceById(id, client);
      if (!existing) throw new AppError("Attendance record not found.", 404);

      const clockInAt = input.clock_in_at ?? existing.clock_in_at;
      const clockOutAt =
        input.clock_out_at !== undefined ? input.clock_out_at : existing.clock_out_at;
      const clockOutForCalc = clockOutAt ?? null;
      if (clockOutForCalc) {
        const inMs = new Date(clockInAt).getTime();
        const outMs = new Date(clockOutForCalc).getTime();
        if (outMs <= inMs) throw new AppError("Clock-out time must be after clock-in time.", 400);
      }

      const schedule = await findScheduleForAttendance(existing.employee_id, existing.work_date, client);
      const computed = computeAttendanceMetrics({
        clockInAt,
        clockOutAt: clockOutForCalc,
        schedule: asMetricsSchedule(schedule),
      });
      const status = input.status ?? computed.status;
      const updated = await HrmWorkforceModel.updateAttendance(client, id, {
        scheduleId: schedule?.scheduleId ?? existing.schedule_id,
        clockInAt,
        clockOutAt: clockOutForCalc,
        status,
        lateMinutes: computed.lateMinutes,
        earlyLeaveMinutes: computed.earlyLeaveMinutes,
        overtimeMinutes: computed.overtimeMinutes,
        workedMinutes: computed.workedMinutes,
        lateSeconds: computed.lateSeconds,
        earlyLeaveSeconds: computed.earlyLeaveSeconds,
        overtimeSeconds: computed.overtimeSeconds,
        workedSeconds: computed.workedSeconds,
        source: "admin",
        note: input.note !== undefined ? input.note : existing.note,
        actorUserId: actor.userId,
      });
      if (!updated) throw new AppError("Attendance record not found.", 404);
      await syncExistingScheduleStatus(
        client,
        existing.employee_id,
        dateKey(existing.work_date),
        updated,
      );

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "attendance.updated",
          entityType: "attendance",
          entityId: id,
          oldValues: existing,
          newValues: updated,
        },
        client,
      );
      return HrmWorkforceModel.findAttendanceById(id, client);
    });
  },

  async deleteAttendance(id: string, actor: Actor) {
    return withTransaction(async (client) => {
      const existing = await HrmWorkforceModel.findAttendanceById(id, client);
      if (!existing) throw new AppError("Attendance record not found.", 404);
      await HrmWorkforceModel.deleteAttendance(client, id);
      await syncExistingScheduleStatus(
        client,
        existing.employee_id,
        dateKey(existing.work_date),
        null,
      );
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "attendance.deleted",
          entityType: "attendance",
          entityId: id,
          oldValues: existing,
        },
        client,
      );
      return { id };
    });
  },

  async selfClockIn(
    employee: HrmEmployeeRecord,
    note: string | undefined,
    actor: Actor,
    now: Date = new Date(),
  ) {
    const today = todayDhaka(now);
    return withTransaction(async (client) => {
      // Resolve both explicit/exchange rows and the employee's recurring work
      // pattern (assigned shift + custom start/end/break + working days).
      const calendar = await resolveScheduleCalendar(
        employee,
        addDays(today, -1),
        today,
        client,
      );
      const nowMs = now.getTime();
      const candidates = calendar.days
        .map((day) => getExpectedScheduleFromCalendarDay(day))
        .filter((s): s is ResolvedSchedule => Boolean(s))
        .filter((s) => s.status === "assigned")
        .filter((s) => {
          const startMs = new Date(s.scheduledStart).getTime();
          const endMs = new Date(s.scheduledEnd).getTime();
          return nowMs >= startMs - 2 * 60 * 60 * 1000 && nowMs <= endMs + 2 * 60 * 60 * 1000;
        })
        .sort(
          (a, b) =>
            new Date(b.scheduledStart).getTime() - new Date(a.scheduledStart).getTime(),
        );
      const schedule = candidates[0];
      if (!schedule) {
        const config = calendar.config;
        const hasAnyConfig = Boolean(config.workingDays || config.shift.startTime);
        if (!hasAnyConfig) {
          throw new AppError(
            "Your work schedule is not configured yet. Please contact an administrator.",
            400,
          );
        }
        const todayDay = calendar.byDate.get(today);
        if (todayDay?.isHoliday) {
          throw new AppError("Today is a company holiday.", 400);
        }
        if (todayDay?.fullDayLeave && !todayDay.explicitActive) {
          throw new AppError("You are on approved leave today.", 400);
        }
        if (
          config.workingDays &&
          todayDay &&
          !todayDay.resolved &&
          !todayDay.explicitActive &&
          todayDay.patternWeeklyOff
        ) {
          throw new AppError("Today is not one of your scheduled working days.", 400);
        }
        throw new AppError("No scheduled shift is active for clock-in right now.", 400);
      }

      const workDate = schedule.workDate;
      const existing = await HrmWorkforceModel.findAttendanceByEmployeeDate(
        employee.id,
        workDate,
        client,
      );
      if (existing) {
        throw new AppError("You have already clocked in for this shift.", 409);
      }

      // Never materialise a schedule row at clock-in. If a confirmed exchange
      // (or legacy explicit) row exists, link the attendance to it; otherwise
      // leave schedule_id null until the post-day job records the day.
      const scheduleId = schedule.scheduleId ?? null;

      const clockInAt = now.toISOString();
      const computed = computeAttendanceMetrics({
        clockInAt,
        clockOutAt: null,
        schedule: asMetricsSchedule(schedule),
      });
      const record = await HrmWorkforceModel.insertAttendance(client, {
        employeeId: employee.id,
        scheduleId,
        workDate,
        clockInAt,
        clockOutAt: null,
        status: computed.status,
        lateMinutes: computed.lateMinutes,
        earlyLeaveMinutes: 0,
        overtimeMinutes: 0,
        workedMinutes: 0,
        lateSeconds: computed.lateSeconds,
        earlyLeaveSeconds: 0,
        overtimeSeconds: 0,
        workedSeconds: 0,
        source: "self",
        note: note ?? null,
        actorUserId: employee.user_id,
      });
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          actorEmployeeId: employee.id,
          action: "attendance.clock_in",
          entityType: "attendance",
          entityId: record.id,
          newValues: record,
        },
        client,
      );
      return HrmWorkforceModel.findAttendanceById(record.id, client);
    });
  },

  async selfClockOut(
    employee: HrmEmployeeRecord,
    note: string | undefined,
    actor: Actor,
    now: Date = new Date(),
  ) {
    const today = todayDhaka(now);
    return withTransaction(async (client) => {
      const openResult = await client.query<AttendanceRecord>(
        `SELECT * FROM attendance_records
         WHERE employee_id = $1 AND clock_out_at IS NULL
           AND work_date >= $2::date AND work_date <= $3::date
         ORDER BY clock_in_at DESC
         LIMIT 1
         FOR UPDATE`,
        [employee.id, addDays(today, -1), today],
      );
      const existing = openResult.rows[0];
      if (!existing) {
        throw new AppError("No open clock-in was found to clock out from.", 409);
      }

      const resolved = await resolveScheduleForDate(employee, existing.work_date, client);
      let metricsSchedule: MetricsSchedule | null = asMetricsSchedule(resolved);
      let scheduleId = resolved?.scheduleId ?? existing.schedule_id ?? null;
      if (!metricsSchedule && existing.schedule_id) {
        const row = await HrmWorkforceModel.findScheduleById(existing.schedule_id, client);
        metricsSchedule = asMetricsSchedule(row);
        scheduleId = existing.schedule_id;
      }
      if (!metricsSchedule) {
        const calendar = await resolveScheduleCalendar(
          employee,
          existing.work_date,
          existing.work_date,
          client,
        );
        const fallback = calendar.byDate.get(existing.work_date)?.resolved ?? null;
        metricsSchedule = asMetricsSchedule(fallback);
        scheduleId = fallback?.scheduleId ?? scheduleId;
      }

      const clockOutAt = now.toISOString();
      const computed = computeAttendanceMetrics({
        clockInAt: existing.clock_in_at,
        clockOutAt,
        schedule: metricsSchedule,
      });
      const updated = await HrmWorkforceModel.updateAttendance(client, existing.id, {
        scheduleId,
        clockInAt: existing.clock_in_at,
        clockOutAt,
        status: computed.status,
        lateMinutes: computed.lateMinutes,
        earlyLeaveMinutes: computed.earlyLeaveMinutes,
        overtimeMinutes: computed.overtimeMinutes,
        workedMinutes: computed.workedMinutes,
        lateSeconds: computed.lateSeconds,
        earlyLeaveSeconds: computed.earlyLeaveSeconds,
        overtimeSeconds: computed.overtimeSeconds,
        workedSeconds: computed.workedSeconds,
        source: "self",
        note: note ?? existing.note,
        actorUserId: employee.user_id,
      });
      if (!updated) throw new AppError("Attendance could not be updated.", 409);
      await syncExistingScheduleStatus(
        client,
        employee.id,
        dateKey(existing.work_date),
        updated,
      );

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          actorEmployeeId: employee.id,
          action: "attendance.clock_out",
          entityType: "attendance",
          entityId: existing.id,
          oldValues: existing,
          newValues: updated,
        },
        client,
      );
      return HrmWorkforceModel.findAttendanceById(existing.id, client);
    });
  },

  /* ------------------------------- Holidays ------------------------------ */
  async listHolidays(filters: { from?: string; to?: string; year?: number }) {
    let from = filters.from;
    let to = filters.to;
    if (!from && !to && filters.year) {
      from = `${filters.year}-01-01`;
      to = `${filters.year}-12-31`;
    }
    return HrmWorkforceModel.listHolidays({ from, to });
  },

  async createHoliday(input: CreateHolidayInput, actor: Actor) {
    try {
      return await withTransaction(async (client) => {
        const created = await HrmWorkforceModel.createHoliday(client, {
          holidayDate: input.holiday_date,
          name: input.name,
          isPaid: input.is_paid,
          note: input.note ?? null,
          createdBy: actor.userId,
        });
        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "holiday.created",
            entityType: "holiday",
            entityId: created.id,
            newValues: created,
          },
          client,
        );
        return created;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppError("A holiday already exists on that date.", 409);
      }
      throw err;
    }
  },

  async updateHoliday(id: string, input: UpdateHolidayInput, actor: Actor) {
    try {
      return await withTransaction(async (client) => {
        const existingResult = await client.query<HolidayRecord>(
          "SELECT * FROM holidays WHERE id = $1 LIMIT 1 FOR UPDATE",
          [id],
        );
        const existing = existingResult.rows[0];
        if (!existing) throw new AppError("Holiday not found.", 404);
        const updated = await HrmWorkforceModel.updateHoliday(client, id, {
          holidayDate: input.holiday_date,
          name: input.name,
          isPaid: input.is_paid,
          note: input.note,
        });
        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "holiday.updated",
            entityType: "holiday",
            entityId: id,
            oldValues: existing,
            newValues: updated,
          },
          client,
        );
        return updated;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppError("A holiday already exists on that date.", 409);
      }
      throw err;
    }
  },

  async deleteHoliday(id: string, actor: Actor) {
    return withTransaction(async (client) => {
      const existingResult = await client.query<HolidayRecord>(
        "SELECT * FROM holidays WHERE id = $1 LIMIT 1",
        [id],
      );
      const existing = existingResult.rows[0];
      if (!existing) throw new AppError("Holiday not found.", 404);
      await HrmWorkforceModel.deleteHoliday(client, id);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "holiday.deleted",
          entityType: "holiday",
          entityId: id,
          oldValues: existing,
        },
        client,
      );
      return { id };
    });
  },

  /* ------------------------- Special working days ----------------------- */
  async listSpecialWorkingDays(filters: { from?: string; to?: string; year?: number }) {
    let from = filters.from;
    let to = filters.to;
    if (!from && !to && filters.year) {
      from = `${filters.year}-01-01`;
      to = `${filters.year}-12-31`;
    }
    return HrmWorkforceModel.listSpecialWorkingDays({ from, to });
  },

  async createSpecialWorkingDay(input: CreateSpecialWorkingDayInput, actor: Actor) {
    try {
      return await withTransaction(async (client) => {
        const created = await HrmWorkforceModel.createSpecialWorkingDay(client, {
          workDate: input.work_date,
          name: input.name,
          note: input.note ?? null,
          createdBy: actor.userId,
        });
        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "special_working_day.created",
            entityType: "special_working_day",
            entityId: created.id,
            newValues: created,
          },
          client,
        );
        return created;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppError("A special working day already exists on that date.", 409);
      }
      throw err;
    }
  },

  async updateSpecialWorkingDay(
    id: string,
    input: UpdateSpecialWorkingDayInput,
    actor: Actor,
  ) {
    try {
      return await withTransaction(async (client) => {
        const existingResult = await client.query<SpecialWorkingDayRecord>(
          "SELECT * FROM special_working_days WHERE id = $1 LIMIT 1 FOR UPDATE",
          [id],
        );
        const existing = existingResult.rows[0];
        if (!existing) throw new AppError("Special working day not found.", 404);
        const updated = await HrmWorkforceModel.updateSpecialWorkingDay(client, id, {
          workDate: input.work_date,
          name: input.name,
          note: input.note,
        });
        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "special_working_day.updated",
            entityType: "special_working_day",
            entityId: id,
            oldValues: existing,
            newValues: updated,
          },
          client,
        );
        return updated;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppError("A special working day already exists on that date.", 409);
      }
      throw err;
    }
  },

  async deleteSpecialWorkingDay(id: string, actor: Actor) {
    return withTransaction(async (client) => {
      const existingResult = await client.query<SpecialWorkingDayRecord>(
        "SELECT * FROM special_working_days WHERE id = $1 LIMIT 1",
        [id],
      );
      const existing = existingResult.rows[0];
      if (!existing) throw new AppError("Special working day not found.", 404);
      await HrmWorkforceModel.deleteSpecialWorkingDay(client, id);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "special_working_day.deleted",
          entityType: "special_working_day",
          entityId: id,
          oldValues: existing,
        },
        client,
      );
      return { id };
    });
  },
};
