import type { PoolClient } from "pg";
import {
  HrmWorkforceModel,
  type HolidayRecord,
  type ScheduleStatus,
  type ScheduleWithDetails,
  type ShiftRecord,
} from "../../models/hrm/workforce.model";
import type { HrmEmployeeRecord } from "../../types";
import { AppError } from "../../utils/AppError";
import {
  eachDate,
  formatTimeForDb,
  dhakaLocalToIso,
  weekdayOfDate,
} from "../../utils/hrm-date";

/**
 * Effective shift configuration resolved from an employee's assigned shift and
 * per-employee overrides (start/end/break). Employees can fully customise their
 * own start, end and break without affecting the shared shift template.
 */
export interface EffectiveShiftConfig {
  shiftId: string | null;
  shiftName: string | null;
  startTime: string | null;
  endTime: string | null;
  crossesMidnight: boolean;
  breakMinutes: number;
  breakOverridden: boolean;
  timeOverridden: boolean;
  graceLateMinutes: number;
  graceEarlyMinutes: number;
  /** Whether the employee opted into custom schedule times/break. */
  customEnabled: boolean;
  /** Net scheduled working minutes per day = shift span - configured break. */
  dailyWorkingMinutes: number | null;
  source: "employee_override" | "assigned_shift" | "custom" | "none";
}

export interface EmployeeWorkConfig {
  employeeId: string;
  employmentType: string;
  /** 0 = Sunday ... 6 = Saturday. Null = no weekly pattern configured (legacy). */
  workingDays: number[] | null;
  /** 0 = Sunday ... 6 = Saturday. Configured weekend days (never normal working days). */
  weekendDays: number[];
  shift: EffectiveShiftConfig;
}

/** Row shape that can come from employees + joined shift columns. */
export interface WorkConfigSourceRow {
  employment_type?: string | null;
  assigned_shift_id?: string | null;
  working_days?: number[] | null;
  weekend_days?: number[] | null;
  schedule_start_time?: string | null;
  schedule_end_time?: string | null;
  schedule_break_minutes?: number | null;
  schedule_crosses_midnight?: boolean | null;
  schedule_custom_enabled?: boolean | null;
  // Joined shift fields (aliases used in payroll queries)
  shift_id?: string | null;
  shift_name?: string | null;
  shift_start_time?: string | null;
  shift_end_time?: string | null;
  shift_crosses_midnight?: boolean | null;
  shift_break_minutes?: number | null;
  shift_grace_late_minutes?: number | null;
  shift_grace_early_minutes?: number | null;
}

export type ResolvedSchedule = {
  scheduleId: string | null;
  shiftId: string | null;
  workDate: string;
  scheduledStart: string;
  scheduledEnd: string;
  shiftName: string;
  breakMinutes: number;
  graceLateMinutes: number;
  graceEarlyMinutes: number;
  status: ScheduleStatus;
  source: "exchange" | "explicit" | "weekly_pattern";
  crossesMidnight: boolean;
  employmentType: string;
  shiftExchangeRequestId: string | null;
};

export interface ResolvedCalendarDay {
  date: string;
  resolved: ResolvedSchedule | null;
  explicitStatus: ScheduleStatus | null;
  explicitActive: boolean;
  explicitExchange: boolean;
  explicitCancelled: boolean;
  explicitSwapped: boolean;
  isHoliday: boolean;
  holiday: HolidayRecord | null;
  isSpecialWorkingDay: boolean;
  fullDayLeave: boolean;
  leaveTypeName: string | null;
  withinEmployment: boolean;
  /** Whether the employee's weekly pattern expects work on this weekday (special day overrides). */
  patternWorkingDay: boolean | null;
  /** Pattern-based weekly off day (null when no weekly pattern is configured). */
  patternWeeklyOff: boolean | null;
}

/**
 * Active schedule assignment statuses. `assigned` is used only for a confirmed
 * shift-exchange assignment awaiting completion (and legacy unprocessed rows);
 * `worked`/`attempt`/`absent` are recorded outcomes; `completed` is legacy.
 */
export const ACTIVE_SCHEDULE_STATUSES: ReadonlySet<string> = new Set([
  "assigned",
  "worked",
  "attempt",
  "absent",
  "completed",
]);

export function isActiveScheduleStatus(status: unknown): boolean {
  return typeof status === "string" && ACTIVE_SCHEDULE_STATUSES.has(status);
}

export function timeToMinutes(value: string): number {
  const formatted = formatTimeForDb(value);
  const [h, m] = formatted.split(":").map((part) => Number(part));
  return (h || 0) * 60 + (m || 0);
}

export function shiftSpanMinutes(startTime: string, endTime: string, crossesMidnight: boolean): number {
  const start = timeToMinutes(startTime);
  const end = timeToMinutes(endTime);
  const crosses = crossesMidnight || end <= start;
  const span = crosses ? 1440 - start + end : end - start;
  return span > 0 ? span : 0;
}

export function formatEmploymentTypeLabel(value: string | null | undefined): string {
  switch (String(value ?? "").toLowerCase()) {
    case "full_time":
      return "Full-time";
    case "part_time":
      return "Part-time";
    case "contract":
      return "Contract";
    case "intern":
      return "Intern";
    case "probation":
      return "Probation";
    case "consultant":
      return "Consultant";
    default: {
      const raw = String(value ?? "").trim();
      if (!raw) return "Full-time";
      return raw
        .split(/[_\s-]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
        .join("-");
    }
  }
}

function normalizeWorkingDays(days: unknown): number[] | null {
  if (!Array.isArray(days) || days.length === 0) return null;
  const cleaned = Array.from(
    new Set(days.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)),
  ).sort((a, b) => a - b);
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeWeekendDays(days: unknown): number[] {
  if (!Array.isArray(days) || days.length === 0) return [];
  const cleaned = Array.from(
    new Set(days.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)),
  ).sort((a, b) => a - b);
  return cleaned.slice(0, 2);
}

function dateKey(value: unknown): string {
  return String(value ?? "").slice(0, 10);
}

/**
 * Whether an employee's employment range covers the calendar date. Checks both
 * joining date and termination date (termination date itself is still employed).
 */
export function isEmployeeEligibleOnDate(employee: HrmEmployeeRecord, date: string): boolean {
  const joined = employee.joined_at ? dateKey(employee.joined_at) : null;
  if (joined && date < joined) return false;
  const terminated = employee.termination_date ? dateKey(employee.termination_date) : null;
  if (terminated && date > terminated) return false;
  return true;
}

/** Pure resolver shared by the employee service, attendance and payroll. */
export function buildWorkConfig(row: WorkConfigSourceRow, employeeId = ""): EmployeeWorkConfig {
  const workingDays = normalizeWorkingDays(row.working_days);
  const weekendDays = normalizeWeekendDays(row.weekend_days);
  const employmentType = row.employment_type || "full_time";
  // Custom timings are only honoured when the employee explicitly enabled them.
  // Disabled rows are treated as if no custom values were stored.
  const customEnabled = Boolean(row.schedule_custom_enabled);
  const customStartRaw =
    customEnabled && row.schedule_start_time ? formatTimeForDb(row.schedule_start_time) : null;
  const customEndRaw =
    customEnabled && row.schedule_end_time ? formatTimeForDb(row.schedule_end_time) : null;
  const hasCustomTimes = Boolean(customStartRaw && customEndRaw);
  const hasShift = Boolean(
    (row.assigned_shift_id || row.shift_id) && row.shift_start_time && row.shift_end_time,
  );

  const empty: EffectiveShiftConfig = {
    shiftId: row.assigned_shift_id ?? row.shift_id ?? null,
    shiftName: row.shift_name ?? null,
    startTime: null,
    endTime: null,
    crossesMidnight: false,
    breakMinutes: 0,
    breakOverridden: false,
    timeOverridden: false,
    graceLateMinutes: 0,
    graceEarlyMinutes: 0,
    customEnabled,
    dailyWorkingMinutes: null,
    source: "none",
  };

  if (hasShift) {
    const shiftStart = formatTimeForDb(row.shift_start_time as string);
    const shiftEnd = formatTimeForDb(row.shift_end_time as string);
    const timeOverridden = customEnabled && hasCustomTimes;
    const startTime = timeOverridden ? (customStartRaw as string) : shiftStart;
    const endTime = timeOverridden ? (customEndRaw as string) : shiftEnd;
    let crossesMidnight: boolean;
    if (customEnabled && row.schedule_crosses_midnight !== null && row.schedule_crosses_midnight !== undefined) {
      crossesMidnight = Boolean(row.schedule_crosses_midnight);
    } else if (timeOverridden) {
      crossesMidnight = timeToMinutes(endTime) <= timeToMinutes(startTime);
    } else {
      crossesMidnight = Boolean(row.shift_crosses_midnight);
    }
    const breakOverridden =
      customEnabled &&
      row.schedule_break_minutes !== null &&
      row.schedule_break_minutes !== undefined;
    const breakMinutes = Math.max(
      0,
      Number(breakOverridden ? row.schedule_break_minutes : (row.shift_break_minutes ?? 0)) || 0,
    );
    const span = shiftSpanMinutes(startTime, endTime, crossesMidnight);
    if (span <= 0) return { employeeId, employmentType, workingDays, weekendDays, shift: empty };
    if (breakMinutes >= span) {
      throw new AppError("Break duration must be shorter than the scheduled shift duration.", 400);
    }
    return {
      employeeId,
      employmentType,
      workingDays,
      weekendDays,
      shift: {
        shiftId: row.assigned_shift_id ?? row.shift_id ?? null,
        shiftName: row.shift_name ?? "Assigned shift",
        startTime,
        endTime,
        crossesMidnight,
        breakMinutes,
        breakOverridden,
        timeOverridden,
        graceLateMinutes: Number(row.shift_grace_late_minutes ?? 0) || 0,
        graceEarlyMinutes: Number(row.shift_grace_early_minutes ?? 0) || 0,
        customEnabled,
        dailyWorkingMinutes: Math.max(1, span - breakMinutes),
        source: timeOverridden || breakOverridden ? "employee_override" : "assigned_shift",
      },
    };
  }

  // No assigned shift template: a fully custom schedule requires the explicit
  // custom-time opt-in plus both start and end times.
  if (customEnabled && hasCustomTimes) {
    const crossesMidnight =
      row.schedule_crosses_midnight !== null && row.schedule_crosses_midnight !== undefined
        ? Boolean(row.schedule_crosses_midnight)
        : timeToMinutes(customEndRaw as string) <= timeToMinutes(customStartRaw as string);
    const breakMinutes = Math.max(0, Number(row.schedule_break_minutes ?? 0) || 0);
    const span = shiftSpanMinutes(customStartRaw as string, customEndRaw as string, crossesMidnight);
    if (span <= 0) return { employeeId, employmentType, workingDays, weekendDays, shift: empty };
    if (breakMinutes >= span) {
      throw new AppError("Break duration must be shorter than the scheduled shift duration.", 400);
    }
    return {
      employeeId,
      employmentType,
      workingDays,
      weekendDays,
      shift: {
        shiftId: null,
        shiftName: "Custom schedule",
        startTime: customStartRaw as string,
        endTime: customEndRaw as string,
        crossesMidnight,
        breakMinutes,
        breakOverridden: true,
        timeOverridden: true,
        graceLateMinutes: 0,
        graceEarlyMinutes: 0,
        customEnabled: true,
        dailyWorkingMinutes: Math.max(1, span - breakMinutes),
        source: "custom",
      },
    };
  }

  return { employeeId, employmentType, workingDays, weekendDays, shift: empty };
}

export function buildWorkConfigFromEmployee(
  employee: HrmEmployeeRecord,
  shift: ShiftRecord | null,
): EmployeeWorkConfig {
  return buildWorkConfig(
    {
      employment_type: employee.employment_type,
      assigned_shift_id: employee.assigned_shift_id,
      working_days: employee.working_days,
      weekend_days: employee.weekend_days ?? null,
      schedule_start_time: employee.schedule_start_time,
      schedule_end_time: employee.schedule_end_time,
      schedule_break_minutes: employee.schedule_break_minutes,
      schedule_crosses_midnight: employee.schedule_crosses_midnight,
      schedule_custom_enabled: employee.schedule_custom_enabled ?? false,
      shift_id: shift?.id ?? null,
      shift_name: shift?.name ?? null,
      shift_start_time: shift?.start_time ?? null,
      shift_end_time: shift?.end_time ?? null,
      shift_crosses_midnight: shift?.crosses_midnight ?? null,
      shift_break_minutes: shift?.break_minutes ?? null,
      shift_grace_late_minutes: shift?.grace_late_minutes ?? null,
      shift_grace_early_minutes: shift?.grace_early_minutes ?? null,
    },
    employee.id,
  );
}

export async function loadEmployeeWorkConfig(
  employee: HrmEmployeeRecord,
  client?: PoolClient,
): Promise<EmployeeWorkConfig> {
  const shift = employee.assigned_shift_id
    ? await HrmWorkforceModel.findShiftById(employee.assigned_shift_id, client)
    : null;
  return buildWorkConfigFromEmployee(employee, shift);
}

function mapExplicitSchedule(
  row: ScheduleWithDetails,
  config: EmployeeWorkConfig,
): ResolvedSchedule {
  const workDate = dateKey(row.work_date);
  const isExchange = Boolean(row.shift_exchange_request_id);
  // Snapshot rows (confirmed exchange rows and post-day job rows) store their
  // own timings/break/crosses so later configuration changes never mutate
  // historical assignments. Legacy rows (all snapshot columns NULL) continue
  // to honour the employee's current custom override.
  const isSnapshot =
    isExchange || row.break_minutes !== null || row.crosses_midnight !== null;

  if (isSnapshot) {
    return {
      scheduleId: row.id,
      shiftId: row.shift_id,
      workDate,
      scheduledStart: row.scheduled_start,
      scheduledEnd: row.scheduled_end,
      shiftName: row.shift_name ?? config.shift.shiftName ?? "Custom schedule",
      breakMinutes: Math.max(
        0,
        Number(row.break_minutes ?? row.shift_break_minutes ?? 0) || 0,
      ),
      graceLateMinutes: Number(row.grace_late_minutes) || 0,
      graceEarlyMinutes: Number(row.grace_early_minutes) || 0,
      status: row.status,
      source: isExchange ? "exchange" : "explicit",
      crossesMidnight: Boolean(row.crosses_midnight ?? row.shift_crosses_midnight),
      employmentType: config.employmentType,
      shiftExchangeRequestId: row.shift_exchange_request_id,
    };
  }

  const usesAssignedShift = Boolean(config.shift.shiftId && row.shift_id === config.shift.shiftId);
  const isCustomRow = row.shift_id === null;
  const appliesEmployeeConfig = isCustomRow || usesAssignedShift;
  const breakMinutes =
    appliesEmployeeConfig && config.shift.breakOverridden
      ? config.shift.breakMinutes
      : Math.max(0, Number(row.shift_break_minutes) || 0);
  let crossesMidnight = isCustomRow
    ? config.shift.crossesMidnight
    : Boolean(row.shift_crosses_midnight);
  let scheduledStart = row.scheduled_start;
  let scheduledEnd = row.scheduled_end;
  if (
    appliesEmployeeConfig &&
    config.shift.timeOverridden &&
    config.shift.startTime &&
    config.shift.endTime
  ) {
    // The employee opted into custom start/end times for their own schedule.
    scheduledStart = dhakaLocalToIso(workDate, config.shift.startTime, false);
    scheduledEnd = dhakaLocalToIso(workDate, config.shift.endTime, config.shift.crossesMidnight);
    crossesMidnight = config.shift.crossesMidnight;
  }
  return {
    scheduleId: row.id,
    shiftId: row.shift_id,
    workDate,
    scheduledStart,
    scheduledEnd,
    shiftName: row.shift_name ?? config.shift.shiftName ?? "Custom schedule",
    breakMinutes,
    graceLateMinutes: isCustomRow ? 0 : Number(row.grace_late_minutes) || 0,
    graceEarlyMinutes: isCustomRow ? 0 : Number(row.grace_early_minutes) || 0,
    status: row.status,
    source: "explicit",
    crossesMidnight,
    employmentType: config.employmentType,
    shiftExchangeRequestId: null,
  };
}

/**
 * Effective schedule window for a given date derived from the employee's
 * validated work config (assigned shift and/or custom enabled override).
 */
export function buildEffectiveScheduleWindow(
  config: EmployeeWorkConfig,
  workDate: string,
): {
  shiftId: string | null;
  shiftName: string;
  scheduledStart: string;
  scheduledEnd: string;
  breakMinutes: number;
  crossesMidnight: boolean;
} | null {
  const shift = config.shift;
  if (!shift.startTime || !shift.endTime) return null;
  return {
    shiftId: shift.shiftId,
    shiftName: shift.shiftName ?? "Scheduled shift",
    scheduledStart: dhakaLocalToIso(workDate, shift.startTime, false),
    scheduledEnd: dhakaLocalToIso(workDate, shift.endTime, shift.crossesMidnight),
    breakMinutes: shift.breakMinutes,
    crossesMidnight: shift.crossesMidnight,
  };
}

function buildVirtualSchedule(
  config: EmployeeWorkConfig,
  workDate: string,
): ResolvedSchedule | null {
  const shift = config.shift;
  if (!shift.startTime || !shift.endTime) return null;
  return {
    scheduleId: null,
    shiftId: shift.shiftId,
    workDate,
    scheduledStart: dhakaLocalToIso(workDate, shift.startTime, false),
    scheduledEnd: dhakaLocalToIso(workDate, shift.endTime, shift.crossesMidnight),
    shiftName: shift.shiftName ?? "Scheduled shift",
    breakMinutes: shift.breakMinutes,
    graceLateMinutes: shift.graceLateMinutes,
    graceEarlyMinutes: shift.graceEarlyMinutes,
    status: "assigned",
    source: "weekly_pattern",
    crossesMidnight: shift.crossesMidnight,
    employmentType: config.employmentType,
    shiftExchangeRequestId: null,
  };
}

export interface ResolvedCalendar {
  config: EmployeeWorkConfig;
  days: ResolvedCalendarDay[];
  byDate: Map<string, ResolvedCalendarDay>;
}

/**
 * Build a complete per-day expected-attendance calendar for a date range using
 * dynamic rules: confirmed exchange row > explicit active row > recurring
 * weekly pattern (with holidays, special working days and approved full-day
 * leave). Never creates or mutates schedule records.
 */
export async function resolveScheduleCalendar(
  employee: HrmEmployeeRecord,
  from: string,
  to: string,
  client?: PoolClient,
  preloadedConfig?: EmployeeWorkConfig,
): Promise<ResolvedCalendar> {
  const config = preloadedConfig ?? (await loadEmployeeWorkConfig(employee, client));
  // Sequential queries: callers may pass a shared transaction client.
  const explicitRows = await HrmWorkforceModel.listEmployeeScheduleRowsInRange(
    employee.id,
    from,
    to,
    client,
  );
  const holidays = await HrmWorkforceModel.listHolidaysInRange(from, to, client);
  const specialDays = await HrmWorkforceModel.listSpecialWorkingDaysInRange(from, to, client);
  const leaves = await HrmWorkforceModel.listApprovedLeavesForEmployeeInRange(
    employee.id,
    from,
    to,
    client,
  );
  const holidayByDate = new Map(
    holidays.map((h) => [dateKey(h.holiday_date), h]),
  );
  const specialDates = new Set(specialDays.map((d) => dateKey(d.work_date)));
  const fullDayLeaveByDate = new Map<string, string>();
  for (const leave of leaves) {
    if (leave.is_partial_day) continue;
    const start = dateKey(leave.start_date);
    const end = dateKey(leave.end_date);
    const clippedStart = start < from ? from : start;
    const clippedEnd = end > to ? to : end;
    if (clippedStart > clippedEnd) continue;
    for (const date of eachDate(clippedStart, clippedEnd)) {
      if (!fullDayLeaveByDate.has(date)) {
        fullDayLeaveByDate.set(date, leave.leave_type_name ?? "Approved leave");
      }
    }
  }
  const rowsByDate = new Map<string, ScheduleWithDetails[]>();
  for (const row of explicitRows) {
    const key = dateKey(row.work_date);
    const list = rowsByDate.get(key) ?? [];
    list.push(row);
    rowsByDate.set(key, list);
  }

  const days: ResolvedCalendarDay[] = [];
  for (const date of eachDate(from, to)) {
    const rows = rowsByDate.get(date) ?? [];
    const holiday = holidayByDate.get(date) ?? null;
    const isSpecialWorkingDay = specialDates.has(date);
    const weekday = weekdayOfDate(date);
    const isConfiguredWeekend = config.weekendDays.includes(weekday);
    const patternWorkingDay = config.workingDays
      ? (config.workingDays.includes(weekday) && !isConfiguredWeekend) || isSpecialWorkingDay
      : isConfiguredWeekend && !isSpecialWorkingDay
        ? false
        : null;
    const patternWeeklyOff = config.workingDays
      ? (!config.workingDays.includes(weekday) || isConfiguredWeekend) && !isSpecialWorkingDay
      : null;
    const leaveTypeName = fullDayLeaveByDate.get(date) ?? null;

    let resolved: ResolvedSchedule | null = null;
    let explicitStatus: ResolvedCalendarDay["explicitStatus"] = null;
    let explicitActive = false;
    let explicitExchange = false;
    let explicitCancelled = false;
    let explicitSwapped = false;

    const exchangeRow = rows.find(
      (r) => Boolean(r.shift_exchange_request_id) && isActiveScheduleStatus(r.status),
    );
    const activeRow = exchangeRow ?? rows.find(
      (r) => !r.shift_exchange_request_id && isActiveScheduleStatus(r.status),
    );

    if (activeRow) {
      resolved = mapExplicitSchedule(activeRow, config);
      explicitStatus = activeRow.status;
      explicitActive = true;
      explicitExchange = Boolean(activeRow.shift_exchange_request_id);
    } else if (rows.length > 0) {
      const cancelled = rows.find((r) => r.status === "cancelled");
      const swapped = rows.find((r) => r.status === "swapped");
      if (cancelled) {
        explicitStatus = "cancelled";
        explicitCancelled = true;
      }
      if (swapped) {
        explicitStatus = swapped.status;
        explicitSwapped = true;
      }
      if (cancelled && swapped) {
        explicitStatus = "cancelled";
        explicitCancelled = true;
      }
    } else if (config.workingDays && patternWorkingDay && !holiday) {
      resolved = buildVirtualSchedule(config, date);
    }

    days.push({
      date,
      resolved,
      explicitStatus,
      explicitActive,
      explicitExchange,
      explicitCancelled,
      explicitSwapped,
      isHoliday: Boolean(holiday),
      holiday,
      isSpecialWorkingDay,
      fullDayLeave: Boolean(leaveTypeName),
      leaveTypeName,
      withinEmployment: isEmployeeEligibleOnDate(employee, date),
      patternWorkingDay,
      patternWeeklyOff,
    });
  }

  return { config, days, byDate: new Map(days.map((d) => [d.date, d])) };
}

/**
 * Expected work assignment for a calendar day. Confirmed exchanges always
 * remain active assignments; non-exchange expectations are removed by
 * employment range, full-day approved leave and holidays.
 */
export function getExpectedScheduleFromCalendarDay(
  day: ResolvedCalendarDay | null | undefined,
): ResolvedSchedule | null {
  if (!day) return null;
  if (!day.withinEmployment) return null;
  if (!day.resolved) return null;
  if (day.explicitExchange) return day.resolved;
  if (day.fullDayLeave) return null;
  if (day.isHoliday) return null;
  return day.resolved;
}

/**
 * Resolve the effective schedule for a single employee/date using the dynamic
 * calendar. Never creates a schedule row.
 */
export async function resolveScheduleForDate(
  employee: HrmEmployeeRecord,
  workDate: string,
  client?: PoolClient,
): Promise<ResolvedSchedule | null> {
  const calendar = await resolveScheduleCalendar(employee, workDate, workDate, client);
  return calendar.byDate.get(workDate)?.resolved ?? null;
}

/**
 * Resolve the expected work assignment for an employee/date after applying
 * employment range, approved full-day leave and holidays. Never materialises
 * a schedule record.
 */
export async function resolveExpectedScheduleForDate(
  employee: HrmEmployeeRecord,
  workDate: string,
  client?: PoolClient,
): Promise<ResolvedSchedule | null> {
  const calendar = await resolveScheduleCalendar(employee, workDate, workDate, client);
  return getExpectedScheduleFromCalendarDay(calendar.byDate.get(workDate));
}

/** Half-open timestamp overlap check for two schedule windows. */
export function scheduleWindowsOverlap(
  a: { scheduledStart: string; scheduledEnd: string },
  b: { scheduledStart: string; scheduledEnd: string },
): boolean {
  const aStart = new Date(a.scheduledStart).getTime();
  const aEnd = new Date(a.scheduledEnd).getTime();
  const bStart = new Date(b.scheduledStart).getTime();
  const bEnd = new Date(b.scheduledEnd).getTime();
  if (![aStart, aEnd, bStart, bEnd].every(Number.isFinite)) return false;
  return aStart < bEnd && bStart < aEnd;
}

/**
 * Calendar dates on which an employee is expected to attend for leave/schedule
 * purposes. Configured weekly patterns use the employee's working days and
 * effective shift; employees without a weekly pattern fall back to the payroll
 * policy's weekly-off calendar.
 */
export async function listEmployeeWorkingDates(
  employee: HrmEmployeeRecord,
  start: string,
  end: string,
  fallbackWeeklyOffDays: number[],
  client?: PoolClient,
): Promise<Array<{ date: string; schedule: ResolvedSchedule | null }>> {
  const calendar = await resolveScheduleCalendar(employee, start, end, client);
  const fallbackOff = new Set(fallbackWeeklyOffDays);
  const weekendOff = new Set(calendar.config.weekendDays);
  const out: Array<{ date: string; schedule: ResolvedSchedule | null }> = [];
  for (const day of calendar.days) {
    if (day.isHoliday) continue;
    if (weekendOff.has(weekdayOfDate(day.date)) && !day.isSpecialWorkingDay) continue;
    if (calendar.config.workingDays) {
      if (day.resolved) out.push({ date: day.date, schedule: day.resolved });
      continue;
    }
    const isOff = fallbackOff.has(weekdayOfDate(day.date)) && !day.isSpecialWorkingDay;
    if (!isOff) out.push({ date: day.date, schedule: day.resolved });
  }
  return out;
}
