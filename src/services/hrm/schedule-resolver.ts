import type { PoolClient } from "pg";
import {
  HrmWorkforceModel,
  type HolidayRecord,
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
  shift: EffectiveShiftConfig;
}

/** Row shape that can come from employees + joined shift columns. */
export interface WorkConfigSourceRow {
  employment_type?: string | null;
  assigned_shift_id?: string | null;
  working_days?: number[] | null;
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

export interface ResolvedSchedule {
  scheduleId: string | null;
  shiftId: string | null;
  workDate: string;
  scheduledStart: string;
  scheduledEnd: string;
  shiftName: string;
  breakMinutes: number;
  graceLateMinutes: number;
  graceEarlyMinutes: number;
  status: "assigned" | "completed" | "cancelled" | "swapped";
  source: "explicit" | "weekly_pattern";
  crossesMidnight: boolean;
}

export interface ResolvedCalendarDay {
  date: string;
  resolved: ResolvedSchedule | null;
  explicitStatus: "assigned" | "completed" | "cancelled" | "swapped" | null;
  explicitActive: boolean;
  explicitCancelled: boolean;
  explicitSwapped: boolean;
  isHoliday: boolean;
  holiday: HolidayRecord | null;
  isSpecialWorkingDay: boolean;
  /** Whether the employee's weekly pattern expects work on this weekday (special day overrides). */
  patternWorkingDay: boolean | null;
  /** Pattern-based weekly off day (null when no weekly pattern is configured). */
  patternWeeklyOff: boolean | null;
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

function normalizeWorkingDays(days: unknown): number[] | null {
  if (!Array.isArray(days) || days.length === 0) return null;
  const cleaned = Array.from(
    new Set(days.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)),
  ).sort((a, b) => a - b);
  return cleaned.length > 0 ? cleaned : null;
}

/** Pure resolver shared by the employee service, attendance and payroll. */
export function buildWorkConfig(row: WorkConfigSourceRow, employeeId = ""): EmployeeWorkConfig {
  const workingDays = normalizeWorkingDays(row.working_days);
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
    if (span <= 0) return { employeeId, employmentType, workingDays, shift: empty };
    if (breakMinutes >= span) {
      throw new AppError("Break duration must be shorter than the scheduled shift duration.", 400);
    }
    return {
      employeeId,
      employmentType,
      workingDays,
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
    if (span <= 0) return { employeeId, employmentType, workingDays, shift: empty };
    if (breakMinutes >= span) {
      throw new AppError("Break duration must be shorter than the scheduled shift duration.", 400);
    }
    return {
      employeeId,
      employmentType,
      workingDays,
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

  return { employeeId, employmentType, workingDays, shift: empty };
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
  const usesAssignedShift = Boolean(config.shift.shiftId && row.shift_id === config.shift.shiftId);
  const isCustomRow = row.shift_id === null;
  const appliesEmployeeConfig = isCustomRow || usesAssignedShift;
  const workDate = String(row.work_date).slice(0, 10);
  const breakMinutes =
    appliesEmployeeConfig && config.shift.breakOverridden
      ? config.shift.breakMinutes
      : Math.max(0, Number(row.break_minutes) || 0);
  let crossesMidnight = isCustomRow
    ? config.shift.crossesMidnight
    : Boolean(row.crosses_midnight);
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
  };
}

/**
 * Resolve the effective schedule for a single employee/date.
 * Priority: explicit roster row (any status) > weekly pattern from employee work config > none.
 */
export async function resolveScheduleForDate(
  employee: HrmEmployeeRecord,
  workDate: string,
  client?: PoolClient,
): Promise<ResolvedSchedule | null> {
  const config = await loadEmployeeWorkConfig(employee, client);
  const explicitRows = await HrmWorkforceModel.listEmployeeScheduleRowsInRange(
    employee.id,
    workDate,
    workDate,
    client,
  );
  if (explicitRows.length > 0) {
    const active = explicitRows.find((r) => r.status === "assigned" || r.status === "completed");
    return active ? mapExplicitSchedule(active, config) : null;
  }
  if (!config.workingDays) return null;

  const holidays = await HrmWorkforceModel.listHolidaysInRange(workDate, workDate, client);
  if (holidays.length > 0) return null;
  const specialDays = await HrmWorkforceModel.listSpecialWorkingDaysInRange(
    workDate,
    workDate,
    client,
  );
  const weekday = weekdayOfDate(workDate);
  const isWorking =
    config.workingDays.includes(weekday) || specialDays.length > 0;
  if (!isWorking) return null;
  return buildVirtualSchedule(config, workDate);
}

export interface ResolvedCalendar {
  config: EmployeeWorkConfig;
  days: ResolvedCalendarDay[];
  byDate: Map<string, ResolvedCalendarDay>;
}

/**
 * Build a complete per-day calendar for a date range using explicit roster
 * overrides and the employee's weekly work pattern.
 */
export async function resolveScheduleCalendar(
  employee: HrmEmployeeRecord,
  from: string,
  to: string,
  client?: PoolClient,
): Promise<ResolvedCalendar> {
  const config = await loadEmployeeWorkConfig(employee, client);
  // Sequential queries: callers may pass a shared transaction client.
  const explicitRows = await HrmWorkforceModel.listEmployeeScheduleRowsInRange(
    employee.id,
    from,
    to,
    client,
  );
  const holidays = await HrmWorkforceModel.listHolidaysInRange(from, to, client);
  const specialDays = await HrmWorkforceModel.listSpecialWorkingDaysInRange(from, to, client);
  const holidayByDate = new Map(holidays.map((h) => [String(h.holiday_date).slice(0, 10), h]));
  const specialDates = new Set(specialDays.map((d) => String(d.work_date).slice(0, 10)));
  const rowsByDate = new Map<string, ScheduleWithDetails[]>();
  for (const row of explicitRows) {
    const key = String(row.work_date).slice(0, 10);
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
    const patternWorkingDay = config.workingDays
      ? config.workingDays.includes(weekday) || isSpecialWorkingDay
      : null;
    const patternWeeklyOff = config.workingDays
      ? !config.workingDays.includes(weekday) && !isSpecialWorkingDay
      : null;

    let resolved: ResolvedSchedule | null = null;
    let explicitStatus: ResolvedCalendarDay["explicitStatus"] = null;
    let explicitActive = false;
    let explicitCancelled = false;
    let explicitSwapped = false;

    if (rows.length > 0) {
      const active = rows.find((r) => r.status === "assigned" || r.status === "completed");
      if (active) {
        resolved = mapExplicitSchedule(active, config);
        explicitStatus = active.status;
        explicitActive = true;
      } else {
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
      }
    } else if (config.workingDays && patternWorkingDay && !holiday) {
      resolved = buildVirtualSchedule(config, date);
    }

    days.push({
      date,
      resolved,
      explicitStatus,
      explicitActive,
      explicitCancelled,
      explicitSwapped,
      isHoliday: Boolean(holiday),
      holiday,
      isSpecialWorkingDay,
      patternWorkingDay,
      patternWeeklyOff,
    });
  }

  return { config, days, byDate: new Map(days.map((d) => [d.date, d])) };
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
  const out: Array<{ date: string; schedule: ResolvedSchedule | null }> = [];
  for (const day of calendar.days) {
    if (day.isHoliday) continue;
    if (calendar.config.workingDays) {
      if (day.resolved) out.push({ date: day.date, schedule: day.resolved });
      continue;
    }
    const isOff = fallbackOff.has(weekdayOfDate(day.date)) && !day.isSpecialWorkingDay;
    if (!isOff) out.push({ date: day.date, schedule: day.resolved });
  }
  return out;
}

/**
 * Materialise a concrete `employee_schedules` row for one date when a real
 * event (clock-in or shift exchange) needs a stable schedule reference.
 * Weekly-pattern schedules stay virtual until such an event occurs.
 */
export async function materializeResolvedScheduleForDate(
  client: PoolClient,
  employee: HrmEmployeeRecord,
  workDate: string,
  createdBy: string | null = null,
): Promise<ScheduleWithDetails | null> {
  const existing = await HrmWorkforceModel.listEmployeeScheduleRowsInRange(
    employee.id,
    workDate,
    workDate,
    client,
  );
  const active = existing.find((r) => r.status === "assigned" || r.status === "completed");
  if (active) return active;

  const resolved = await resolveScheduleForDate(employee, workDate, client);
  if (!resolved) return null;
  if (resolved.scheduleId) {
    return (await HrmWorkforceModel.findScheduleById(resolved.scheduleId, client)) ?? null;
  }
  if (!resolved.shiftId && resolved.source !== "weekly_pattern") return null;

  const inserted = await HrmWorkforceModel.insertSchedule(client, {
    employeeId: employee.id,
    shiftId: resolved.shiftId,
    workDate,
    scheduledStart: resolved.scheduledStart,
    scheduledEnd: resolved.scheduledEnd,
    createdBy,
  });
  if (inserted) {
    return HrmWorkforceModel.findScheduleById(inserted.id, client);
  }
  const raced = await HrmWorkforceModel.listEmployeeScheduleRowsInRange(
    employee.id,
    workDate,
    workDate,
    client,
  );
  return raced.find((r) => r.status === "assigned" || r.status === "completed") ?? null;
}
