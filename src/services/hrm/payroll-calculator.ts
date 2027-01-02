import { addDays, eachDate, weekdayOfDate } from "../../utils/hrm-date";
import type { PayrollItemInsert } from "../../models/hrm/payroll.model";

export interface PayrollPolicyValues {
  currency: string;
  lateGraceMinutes: number;
  earlyLeaveGraceMinutes: number;
  latePenaltyAmount: number;
  earlyLeavePenaltyAmount: number;
  lateFreeOccurrences: number;
  absencePenaltyMultiplier: number;
  unpaidLeavePenaltyMultiplier: number;
  overtimeMultiplier: number;
  weeklyOffDays: number[];
  standardWorkdayMinutes: number;
  netPayFloorZero: boolean;
  lateDeductionMethod: "per_minute" | "flat_per_occurrence";
}

export interface PayrollEmployeeSnapshot {
  id: string;
  employeeCode: string | null;
  employeeName: string;
  department: string | null;
  designation: string | null;
  joinedAt: string | null;
  terminationDate: string | null;
  salaryRevisionId: string | null;
  currency: string;
  basicSalary: number;
  houseRentAllowance: number;
  medicalAllowance: number;
  transportAllowance: number;
  otherAllowances: number;
}

export interface PayrollAttendanceSnapshot {
  workDate: string;
  status: string;
  lateMinutes: number;
  earlyLeaveMinutes: number;
  overtimeMinutes: number;
  /** Exact recorded durations (optional; falls back to minutes × 60). */
  lateSeconds?: number;
  earlyLeaveSeconds?: number;
  overtimeSeconds?: number;
}

/**
 * Employee-specific work configuration snapshotted for payroll. When present,
 * `workingDays` replaces the policy weekly-off pattern and `dailyWorkingMinutes`
 * (effective shift span minus configured break) replaces the policy default
 * when converting monthly salary to a per-minute rate.
 */
export interface PayrollWorkScheduleSnapshot {
  workingDays: number[] | null;
  /** Configured weekend days (0 = Sunday ... 6 = Saturday). Never normal working days. */
  weekendDays?: number[] | null;
  dailyWorkingMinutes: number | null;
  shiftName: string | null;
  startTime: string | null;
  endTime: string | null;
  breakMinutes: number | null;
  employmentType: string | null;
  source: string | null;
}

export interface PayrollLeaveSnapshot {
  id?: string;
  startDate: string;
  endDate: string;
  isPaid: boolean;
  leaveTypeName: string;
  /** True for a single-date approved partial-day leave. */
  isPartialDay?: boolean;
  /** Approved partial-day hours (only for partial-day requests). */
  partialHours?: number | null;
}

export interface PayrollHolidaySnapshot {
  holidayDate: string;
  name: string;
  isPaid: boolean;
}

export interface PayrollSpecialWorkingDaySnapshot {
  workDate: string;
  name: string;
}

export interface PayrollAdjustmentSnapshot {
  kind: "addition" | "deduction";
  label: string;
  amount: number;
}

export interface CalculatePayrollItemInput {
  periodStart: string;
  periodEnd: string;
  policy: PayrollPolicyValues;
  employee: PayrollEmployeeSnapshot;
  attendance: PayrollAttendanceSnapshot[];
  leaves: PayrollLeaveSnapshot[];
  holidays: PayrollHolidaySnapshot[];
  specialWorkingDays?: PayrollSpecialWorkingDaySnapshot[];
  /**
   * Effective expected working dates in the period (explicit roster rows plus
   * virtual dates derived from the employee's weekly working-day pattern).
   */
  scheduledDates?: string[];
  /**
   * Original schedule dates that were traded away in an approved shift
   * exchange (status = 'swapped'). These are never counted as absences even
   * when the employee has no other schedules in the period.
   */
  swappedAwayDates?: string[];
  /** Employee work configuration (working days + effective shift/break). */
  workSchedule?: PayrollWorkScheduleSnapshot | null;
  adjustments: PayrollAdjustmentSnapshot[];
}

export type PayrollCalculationResult = Omit<PayrollItemInsert, "employeeId" | "employeeCode" | "employeeName" | "department" | "designation" | "joinedAt" | "salaryRevisionId">;

const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
const maxDate = (a: string, b: string): string => (a >= b ? a : b);
const minDate = (a: string, b: string): string => (a <= b ? a : b);
const asDateKey = (value: string): string => value.slice(0, 10);

function isWithin(date: string, start: string, end: string): boolean {
  return date >= start && date <= end;
}

/**
 * Pure, deterministic payroll calculator. All inputs are already snapshotted
 * by the payroll service; no database or clock access happens here.
 *
 * Definitions:
 * - standardWorkdays = all non-weekly-off days in the period
 * - eligibleWorkdays = non-weekly-off days within the employee's employment window
 * - scheduledDays = eligibleWorkdays minus holidays (days attendance is expected)
 * - Daily rate is monthly gross / standardWorkdays.
 */
export function calculatePayrollItem(input: CalculatePayrollItemInput): PayrollCalculationResult {
  const periodStart = asDateKey(input.periodStart);
  const periodEnd = asDateKey(input.periodEnd);
  const policy = input.policy;
  const employee = input.employee;
  const workSchedule = input.workSchedule ?? null;
  const workingDaysPattern =
    workSchedule?.workingDays && workSchedule.workingDays.length > 0
      ? new Set(workSchedule.workingDays.map((d) => Number(d)))
      : null;
  const weekendDays = new Set(
    (workSchedule?.weekendDays ?? [])
      .map((d) => Number(d))
      .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6),
  );
  const weeklyOff = new Set(workingDaysPattern ? [] : (policy.weeklyOffDays ?? []));
  const configuredDailyMinutes =
    workSchedule?.dailyWorkingMinutes && workSchedule.dailyWorkingMinutes > 0
      ? Number(workSchedule.dailyWorkingMinutes)
      : null;
  const standardWorkdayMinutes = configuredDailyMinutes ?? policy.standardWorkdayMinutes;
  const graceLateSeconds = Math.max(0, Number(policy.lateGraceMinutes) || 0) * 60;
  const graceEarlySeconds = Math.max(0, Number(policy.earlyLeaveGraceMinutes) || 0) * 60;

  const periodDates = eachDate(periodStart, periodEnd);
  const employmentStart = maxDate(periodStart, employee.joinedAt ? asDateKey(employee.joinedAt) : periodStart);
  const employmentEnd = minDate(
    periodEnd,
    employee.terminationDate ? asDateKey(employee.terminationDate) : periodEnd,
  );

  const attendanceByDate = new Map<string, PayrollAttendanceSnapshot>();
  for (const record of input.attendance) {
    attendanceByDate.set(asDateKey(record.workDate), record);
  }
  const holidayByDate = new Map<string, PayrollHolidaySnapshot>();
  for (const holiday of input.holidays) {
    holidayByDate.set(asDateKey(holiday.holidayDate), holiday);
  }
  const specialWorkingDayByDate = new Map<string, PayrollSpecialWorkingDaySnapshot>();
  for (const special of input.specialWorkingDays ?? []) {
    specialWorkingDayByDate.set(asDateKey(special.workDate), special);
  }
  const scheduledDateSet = new Set((input.scheduledDates ?? []).map(asDateKey));
  const hasEmployeeSchedule = Boolean(workingDaysPattern) || scheduledDateSet.size > 0;
  const swappedAwayDateSet = new Set((input.swappedAwayDates ?? []).map(asDateKey));
  // Full-day approved leave spans (deduplicated per leave record so the same
  // approval can never be deducted twice).
  const seenLeaveKeys = new Set<string>();
  const leaveSpans: Array<{
    id: string;
    startDate: string;
    endDate: string;
    isPaid: boolean;
    leaveTypeName: string;
  }> = [];
  const partialLeavesByDate = new Map<
    string,
    { id: string; date: string; isPaid: boolean; leaveTypeName: string; partialHours: number }
  >();
  const partialLeaves: Array<{
    id: string;
    date: string;
    isPaid: boolean;
    leaveTypeName: string;
    partialHours: number;
  }> = [];

  for (const leave of input.leaves) {
    const startDate = asDateKey(leave.startDate);
    const endDate = asDateKey(leave.endDate);
    const key = leave.id ? String(leave.id) : `${startDate}:${endDate}:${leave.leaveTypeName}`;
    if (seenLeaveKeys.has(key)) continue;
    seenLeaveKeys.add(key);
    if (leave.isPartialDay) {
      // Partial-day leave must be approved and single-date. Only unpaid
      // approved partial duration is deductible; paid partial leave is never
      // deducted.
      const partialHours = Math.max(0, Number(leave.partialHours ?? 0) || 0);
      if (!(partialHours > 0)) continue;
      const entry = {
        id: key,
        date: startDate,
        isPaid: leave.isPaid,
        leaveTypeName: leave.leaveTypeName,
        partialHours,
      };
      if (!partialLeavesByDate.has(startDate)) partialLeavesByDate.set(startDate, entry);
      if (!leave.isPaid) partialLeaves.push(entry);
      continue;
    }
    leaveSpans.push({
      id: key,
      startDate,
      endDate,
      isPaid: leave.isPaid,
      leaveTypeName: leave.leaveTypeName,
    });
  }
  const findLeave = (date: string) => leaveSpans.find((leave) => isWithin(date, leave.startDate, leave.endDate));

  const basicSalary = round2(Math.max(0, employee.basicSalary || 0));
  const houseRent = round2(Math.max(0, employee.houseRentAllowance || 0));
  const medical = round2(Math.max(0, employee.medicalAllowance || 0));
  const transport = round2(Math.max(0, employee.transportAllowance || 0));
  const other = round2(Math.max(0, employee.otherAllowances || 0));
  const allowancesTotal = round2(houseRent + medical + transport + other);
  const grossSalary = round2(basicSalary + allowancesTotal);

  let standardWorkdays = 0;
  let eligibleWorkdays = 0;
  let scheduledDays = 0;
  let presentDays = 0;
  let paidLeaveDays = 0;
  let unpaidLeaveDays = 0;
  let absentDays = 0;
  let halfDays = 0;
  let holidayDays = 0;
  let weeklyOffDays = 0;
  let unpaidHolidayDays = 0;
  let lateCount = 0;
  let earlyLeaveCount = 0;
  let totalLateMinutes = 0;
  let totalEarlyMinutes = 0;
  let totalOvertimeMinutes = 0;
  let chargeableLateOccurrences = 0;
  let specialWorkingDaysApplied = 0;
  let notScheduledDays = 0;
  let swappedAwayDays = 0;
  let totalLateSeconds = 0;
  let chargeableLateSeconds = 0;
  let chargeableLateMinutesExact = 0;
  let totalEarlySeconds = 0;
  let totalOvertimeSeconds = 0;

  const dayDecisions: Array<Record<string, unknown>> = [];

  for (const date of periodDates) {
    const specialWorkingDay = specialWorkingDayByDate.get(date);
    const weekday = weekdayOfDate(date);
    const isConfiguredWeekend = weekendDays.has(weekday);
    const patternWeeklyOff = isConfiguredWeekend
      ? true
      : workingDaysPattern
        ? !workingDaysPattern.has(weekday)
        : weeklyOff.has(weekday);
    const explicitlyScheduled = scheduledDateSet.has(date);
    const isWeeklyOffDay = patternWeeklyOff && !specialWorkingDay && !explicitlyScheduled;
    const employed = isWithin(date, employmentStart, employmentEnd);
    const holiday = holidayByDate.get(date);

    if (!isWeeklyOffDay) standardWorkdays += 1;
    if (specialWorkingDay && patternWeeklyOff) specialWorkingDaysApplied += 1;

    if (!employed) {
      continue;
    }

    const attendance = attendanceByDate.get(date);
    if (attendance && isWithin(date, employmentStart, employmentEnd)) {
      const overtimeSeconds =
        attendance.overtimeSeconds !== undefined && attendance.overtimeSeconds !== null
          ? Math.max(0, Number(attendance.overtimeSeconds) || 0)
          : Math.max(0, Number(attendance.overtimeMinutes) || 0) * 60;
      totalOvertimeSeconds += overtimeSeconds;
      totalOvertimeMinutes += Math.floor(overtimeSeconds / 60);
    }

    if (isWeeklyOffDay) {
      weeklyOffDays += 1;
      if (attendance) {
        dayDecisions.push({ date, kind: "weekly_off_attendance", Attendance: attendance.status });
      }
      continue;
    }

    eligibleWorkdays += 1;

    if (holiday) {
      if (holiday.isPaid) {
        holidayDays += 1;
        dayDecisions.push({ date, kind: "paid_holiday", name: holiday.name });
      } else {
        unpaidHolidayDays += 1;
        dayDecisions.push({ date, kind: "unpaid_holiday", name: holiday.name });
      }
      continue;
    }

    const swappedAway = swappedAwayDateSet.has(date);
    const activelyScheduled = scheduledDateSet.has(date);
    const isExpected = hasEmployeeSchedule ? activelyScheduled : !swappedAway;
    if (!isExpected && !attendance) {
      if (swappedAway) {
        swappedAwayDays += 1;
        dayDecisions.push({
          date,
          kind: "shift_exchanged",
          note: "Traded away in an approved shift exchange",
        });
      } else {
        notScheduledDays += 1;
        dayDecisions.push({ date, kind: "not_scheduled", source: "employee_schedule" });
      }
      continue;
    }

    scheduledDays += 1;
    const leave = findLeave(date);
    const partialLeave = partialLeavesByDate.get(date) ?? null;

    if (attendance) {
      const lateSeconds =
        attendance.lateSeconds !== undefined && attendance.lateSeconds !== null
          ? Math.max(0, Number(attendance.lateSeconds) || 0)
          : Math.max(0, Number(attendance.lateMinutes) || 0) * 60;
      const earlySeconds =
        attendance.earlyLeaveSeconds !== undefined && attendance.earlyLeaveSeconds !== null
          ? Math.max(0, Number(attendance.earlyLeaveSeconds) || 0)
          : Math.max(0, Number(attendance.earlyLeaveMinutes) || 0) * 60;

      if (attendance.status === "absent") {
        if (leave) {
          if (leave.isPaid) paidLeaveDays += 1;
          else unpaidLeaveDays += 1;
          dayDecisions.push({ date, kind: "leave_overrides_absent", leaveType: leave.leaveTypeName });
        } else if (partialLeave) {
          dayDecisions.push({
            date,
            kind: "partial_leave_day",
            leaveType: partialLeave.leaveTypeName,
            partialHours: partialLeave.partialHours,
            isPaid: partialLeave.isPaid,
          });
        } else {
          absentDays += 1;
          dayDecisions.push({ date, kind: "absent", source: "attendance_record" });
        }
      } else {
        if (attendance.status === "half_day") {
          halfDays += 1;
          dayDecisions.push({ date, kind: "half_day" });
        } else {
          presentDays += 1;
          dayDecisions.push({ date, kind: "present", status: attendance.status });
        }

        if (lateSeconds > graceLateSeconds) {
          lateCount += 1;
          totalLateSeconds += lateSeconds;
          totalLateMinutes += Math.floor(lateSeconds / 60);
          if (lateCount > policy.lateFreeOccurrences) {
            chargeableLateOccurrences += 1;
            const chargeableForRecord = lateSeconds - graceLateSeconds;
            chargeableLateSeconds += chargeableForRecord;
            chargeableLateMinutesExact += chargeableForRecord / 60;
          }
        }
        if (earlySeconds > graceEarlySeconds) {
          earlyLeaveCount += 1;
          totalEarlySeconds += earlySeconds;
          totalEarlyMinutes += Math.floor(earlySeconds / 60);
        }
      }
      continue;
    }

    if (leave) {
      if (leave.isPaid) paidLeaveDays += 1;
      else unpaidLeaveDays += 1;
      dayDecisions.push({
        date,
        kind: leave.isPaid ? "paid_leave" : "unpaid_leave",
        leaveType: leave.leaveTypeName,
      });
      continue;
    }

    if (partialLeave) {
      dayDecisions.push({
        date,
        kind: "partial_leave_day",
        leaveType: partialLeave.leaveTypeName,
        partialHours: partialLeave.partialHours,
        isPaid: partialLeave.isPaid,
      });
      continue;
    }

    absentDays += 1;
    dayDecisions.push({ date, kind: "absent", source: "no_attendance" });
  }

  const dailyRate = standardWorkdays > 0 ? grossSalary / standardWorkdays : 0;
  const proratedGross = round2(
    standardWorkdays > 0 ? (grossSalary * eligibleWorkdays) / standardWorkdays : grossSalary,
  );
  const totalScheduledWorkingMinutes = standardWorkdays * standardWorkdayMinutes;
  const perMinuteRate =
    totalScheduledWorkingMinutes > 0 ? grossSalary / totalScheduledWorkingMinutes : 0;
  const chargeableLateMinutes = round2(chargeableLateMinutesExact);

  const overtimePay = round2(
    (totalOvertimeSeconds / 60) * perMinuteRate * policy.overtimeMultiplier,
  );
  const lateDeduction =
    policy.lateDeductionMethod === "flat_per_occurrence"
      ? round2(Math.max(0, lateCount - policy.lateFreeOccurrences) * policy.latePenaltyAmount)
      : round2((chargeableLateSeconds / 60) * perMinuteRate);
  const earlyLeaveDeduction = round2(earlyLeaveCount * policy.earlyLeavePenaltyAmount);
  const absenceDeduction = round2(absentDays * dailyRate * policy.absencePenaltyMultiplier);
  // Approved unpaid partial-day leave: deduct only the approved unpaid
  // duration proportionally to the employee's standard workday, once per
  // approved leave record. Never applies to paid/pending/rejected/cancelled.
  const partialUnpaidLeaveDetails: Array<Record<string, unknown>> = [];
  let partialUnpaidLeaveHours = 0;
  let partialUnpaidLeaveDeduction = 0;
  for (const partial of partialLeaves) {
    if (partial.isPaid) continue;
    if (!isWithin(partial.date, periodStart, periodEnd)) continue;
    if (!isWithin(partial.date, employmentStart, employmentEnd)) continue;
    const hours = Math.min(partial.partialHours, 24);
    const scheduledMinutes = standardWorkdayMinutes > 0 ? standardWorkdayMinutes : 0;
    const durationMinutes = Math.min(hours * 60, scheduledMinutes);
    const ratio = scheduledMinutes > 0 ? durationMinutes / scheduledMinutes : 0;
    const amount = round2(dailyRate * ratio * policy.unpaidLeavePenaltyMultiplier);
    partialUnpaidLeaveHours = round2(partialUnpaidLeaveHours + hours);
    partialUnpaidLeaveDeduction = round2(partialUnpaidLeaveDeduction + amount);
    partialUnpaidLeaveDetails.push({
      leaveId: partial.id,
      date: partial.date,
      leaveType: partial.leaveTypeName,
      partialHours: hours,
      scheduledWorkdayMinutes: scheduledMinutes,
      dailyRate: round2(dailyRate),
      penaltyMultiplier: policy.unpaidLeavePenaltyMultiplier,
      amount,
    });
  }
  const fullDayUnpaidLeaveDeduction = round2(
    unpaidLeaveDays * dailyRate * policy.unpaidLeavePenaltyMultiplier,
  );
  const unpaidLeaveDeduction = round2(
    fullDayUnpaidLeaveDeduction + partialUnpaidLeaveDeduction,
  );
  const halfDayDeduction = round2(halfDays * dailyRate * 0.5);
  const unpaidHolidayDeduction = round2(unpaidHolidayDays * dailyRate);

  const adjustmentsAddition = round2(
    input.adjustments
      .filter((adj) => adj.kind === "addition")
      .reduce((sum, adj) => sum + Number(adj.amount || 0), 0),
  );
  const adjustmentsDeduction = round2(
    input.adjustments
      .filter((adj) => adj.kind === "deduction")
      .reduce((sum, adj) => sum + Number(adj.amount || 0), 0),
  );

  const totalDeductions = round2(
    lateDeduction +
      earlyLeaveDeduction +
      absenceDeduction +
      unpaidLeaveDeduction +
      halfDayDeduction +
      unpaidHolidayDeduction +
      adjustmentsDeduction,
  );
  const grossPay = round2(proratedGross + overtimePay + adjustmentsAddition);
  const rawNetPay = round2(grossPay - totalDeductions);
  const netPay = policy.netPayFloorZero ? Math.max(0, rawNetPay) : rawNetPay;

  return {
    currency: employee.currency || policy.currency || "BDT",
    basicSalary,
    allowancesTotal,
    grossSalary,
    proratedGross,
    standardWorkdays,
    eligibleWorkdays,
    scheduledDays,
    presentDays,
    paidLeaveDays,
    unpaidLeaveDays,
    absentDays,
    halfDays,
    holidayDays,
    weeklyOffDays,
    unpaidHolidayDays,
    lateCount,
    earlyLeaveCount,
    totalLateMinutes,
    totalEarlyMinutes,
    overtimeMinutes: totalOvertimeMinutes,
    overtimePay,
    lateDeduction,
    earlyLeaveDeduction,
    absenceDeduction,
    unpaidLeaveDeduction,
    halfDayDeduction,
    unpaidHolidayDeduction,
    adjustmentsAddition,
    adjustmentsDeduction,
    totalDeductions,
    netPay,
    calculationBreakdown: {
      periodStart,
      periodEnd,
      computedAt: new Date().toISOString(),
      policy: {
        currency: policy.currency,
        lateGraceMinutes: policy.lateGraceMinutes,
        earlyLeaveGraceMinutes: policy.earlyLeaveGraceMinutes,
        latePenaltyAmount: policy.latePenaltyAmount,
        earlyLeavePenaltyAmount: policy.earlyLeavePenaltyAmount,
        lateFreeOccurrences: policy.lateFreeOccurrences,
        absencePenaltyMultiplier: policy.absencePenaltyMultiplier,
        unpaidLeavePenaltyMultiplier: policy.unpaidLeavePenaltyMultiplier,
        overtimeMultiplier: policy.overtimeMultiplier,
        weeklyOffDays: policy.weeklyOffDays,
        standardWorkdayMinutes: policy.standardWorkdayMinutes,
        netPayFloorZero: policy.netPayFloorZero,
        lateDeductionMethod: policy.lateDeductionMethod,
      },
      lateDeduction: {
        method: policy.lateDeductionMethod,
        formula:
          policy.lateDeductionMethod === "per_minute"
            ? "monthlyGross / totalScheduledWorkingMinutesInMonth × chargeableLateMinutes (exact late seconds beyond grace, excluding free occurrences)"
            : "chargeableLateOccurrences × latePenaltyAmount",
        source:
          "Actual attendance records (clock-in vs the employee's assigned working schedule start) — one calculation per attendance record date",
        attendanceRecordsUsed: attendanceByDate.size,
        monthlyGross: grossSalary,
        totalScheduledWorkingMinutes,
        scheduledDailyMinutes: standardWorkdayMinutes,
        standardWorkdays,
        graceLateMinutes: policy.lateGraceMinutes,
        totalLateMinutes,
        totalLateSeconds,
        chargeableLateOccurrences,
        chargeableLateMinutes,
        chargeableLateSeconds,
        lateFreeOccurrences: policy.lateFreeOccurrences,
        latePenaltyAmount: policy.latePenaltyAmount,
        amount: lateDeduction,
      },
      unpaidLeaveDeduction: {
        source: "Approved unpaid leave requests only (pending, rejected, cancelled and paid leave never deduct)",
        fullDayUnpaidLeaveDays: unpaidLeaveDays,
        fullDayAmount: fullDayUnpaidLeaveDeduction,
        partialDayEntries: partialUnpaidLeaveDetails,
        partialDayHours: partialUnpaidLeaveHours,
        partialDayAmount: partialUnpaidLeaveDeduction,
        penaltyMultiplier: policy.unpaidLeavePenaltyMultiplier,
        amount: unpaidLeaveDeduction,
        separateFromLateDeduction: true,
      },
      workSchedule: {
        employmentType: workSchedule?.employmentType ?? null,
        workingDays: workingDaysPattern ? Array.from(workingDaysPattern).sort((a, b) => a - b) : null,
        dailyWorkingMinutes: standardWorkdayMinutes,
        dailyWorkingMinutesSource: configuredDailyMinutes ? "employee_shift" : "policy_default",
        shiftName: workSchedule?.shiftName ?? null,
        startTime: workSchedule?.startTime ?? null,
        endTime: workSchedule?.endTime ?? null,
        breakMinutes: workSchedule?.breakMinutes ?? null,
        source: workSchedule?.source ?? null,
      },
      salarySnapshot: {
        salaryRevisionId: employee.salaryRevisionId,
        basicSalary,
        houseRentAllowance: houseRent,
        medicalAllowance: medical,
        transportAllowance: transport,
        otherAllowances: other,
        allowancesTotal,
        grossSalary,
        employmentStart,
        employmentEnd,
      },
      rates: {
        dailyRate: round2(dailyRate),
        perMinuteRate: round2(perMinuteRate * 10000) / 10000,
        overtimeMultiplier: policy.overtimeMultiplier,
      },
      counts: {
        standardWorkdays,
        eligibleWorkdays,
        scheduledDays,
        presentDays,
        paidLeaveDays,
        unpaidLeaveDays,
        absentDays,
        halfDays,
        holidayDays,
        weeklyOffDays,
        unpaidHolidayDays,
        lateCount,
        earlyLeaveCount,
        totalLateMinutes,
        totalLateSeconds,
        totalEarlyMinutes,
        totalEarlySeconds,
        totalOvertimeMinutes,
        totalOvertimeSeconds,
        specialWorkingDaysApplied,
        notScheduledDays,
        swappedAwayDays,
        expectedDaysSource: hasEmployeeSchedule
          ? workingDaysPattern
            ? "employee_work_schedule"
            : "employee_schedule"
          : "policy_calendar",
        partialUnpaidLeaveHours,
      },
      adjustments: input.adjustments.map((adj) => ({
        kind: adj.kind,
        label: adj.label,
        amount: round2(Number(adj.amount) || 0),
      })),
      amounts: {
        proratedGross,
        overtimePay,
        adjustmentsAddition,
        lateDeduction,
        earlyLeaveDeduction,
        absenceDeduction,
        unpaidLeaveDeduction,
        halfDayDeduction,
        unpaidHolidayDeduction,
        adjustmentsDeduction,
        totalDeductions,
        grossPay,
        rawNetPay,
        netPay,
      },
      days: dayDecisions,
    },
  };
}

/** Convenience helper to compute inclusive leave calendar days. */
export function inclusiveCalendarDays(startDate: string, endDate: string): number {
  const start = asDateKey(startDate);
  const end = asDateKey(endDate);
  if (end < start) return 0;
  let count = 0;
  let cursor = start;
  while (cursor <= end && count < 4000) {
    count += 1;
    cursor = addDays(cursor, 1);
  }
  return count;
}
