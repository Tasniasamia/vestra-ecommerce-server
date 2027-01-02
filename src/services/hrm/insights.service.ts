import { query } from "../../config/db";
import { HrmActivityModel } from "../../models/hrm/activity.model";
import { HrmEmployeeModel } from "../../models/hrm/employee.model";
import { HrmPayrollModel } from "../../models/hrm/payroll.model";
import { HrmWorkforceModel } from "../../models/hrm/workforce.model";
import { AppError } from "../../utils/AppError";
import { addDays, eachDate, todayDhaka } from "../../utils/hrm-date";
import { HrmLeaveService } from "./leave.service";
import { round2 } from "./helpers";
import {
  getExpectedScheduleFromCalendarDay,
  resolveScheduleCalendar,
} from "./schedule-resolver";

export interface PerformanceRow {
  employee_id: string;
  employee_code: string | null;
  full_name: string;
  department: string | null;
  designation: string | null;
  status: string;
  attendance_records: number;
  scheduled_days: number;
  present_days: number;
  late_days: number;
  early_leave_days: number;
  late_and_early_days: number;
  half_days: number;
  absent_days: number;
  total_late_minutes: number;
  total_early_minutes: number;
  overtime_minutes: number;
  worked_minutes: number;
  approved_leave_days: number;
  score: number;
  rank: number;
  breakdown: {
    attendance_rate: number;
    punctuality_rate: number;
    overtime_score: number;
    weights: { attendance: number; punctuality: number; overtime: number };
  };
}

interface AttendanceAgg {
  employee_id: string;
  total_records: number;
  present_days: number;
  late_days: number;
  early_leave_days: number;
  late_and_early_days: number;
  half_days: number;
  absent_days: number;
  total_late_minutes: number;
  total_early_minutes: number;
  overtime_minutes: number;
  worked_minutes: number;
}

function firstDayOfMonthDhaka(): string {
  return `${todayDhaka().slice(0, 8)}01`;
}

function resolvePeriod(from?: string, to?: string): { from: string; to: string } {
  const end = to ?? todayDhaka();
  const start = from ?? `${end.slice(0, 8)}01`;
  if (start > end) throw new AppError("from date must be on or before to date.", 400);
  const days = eachDate(start, end);
  if (days.length === 0 || days.length > 366) {
    throw new AppError("Performance period must be between 1 and 366 days.", 400);
  }
  return { from: start, to: end };
}

export interface PerformanceScoringSettings {
  attendance_weight: number;
  punctuality_weight: number;
  overtime_weight: number;
  overtime_points_per_hour: number;
  updated_at?: string | null;
  updated_by?: string | null;
}

const DEFAULT_SCORING: PerformanceScoringSettings = {
  attendance_weight: 0.65,
  punctuality_weight: 0.25,
  overtime_weight: 0.1,
  overtime_points_per_hour: 10,
  updated_at: null,
  updated_by: null,
};

async function loadPerformanceSettings(): Promise<PerformanceScoringSettings> {
  const { rows } = await query<{
    attendance_weight: string;
    punctuality_weight: string;
    overtime_weight: string;
    overtime_points_per_hour: string;
    updated_at: string | null;
    updated_by: string | null;
  }>(
    `SELECT attendance_weight, punctuality_weight, overtime_weight,
            overtime_points_per_hour, updated_at, updated_by
     FROM hrm_performance_settings WHERE id = 1 LIMIT 1`,
  );
  const row = rows[0];
  if (!row) return DEFAULT_SCORING;
  return {
    attendance_weight: Number(row.attendance_weight),
    punctuality_weight: Number(row.punctuality_weight),
    overtime_weight: Number(row.overtime_weight),
    overtime_points_per_hour: Number(row.overtime_points_per_hour),
    updated_at: row.updated_at,
    updated_by: row.updated_by,
  };
}

function scoringWeights(settings: PerformanceScoringSettings) {
  return {
    attendance: settings.attendance_weight,
    punctuality: settings.punctuality_weight,
    overtime: settings.overtime_weight,
  };
}

async function computePerformanceRows(filters: {
  from?: string;
  to?: string;
  department?: string;
}): Promise<{
  from: string;
  to: string;
  rows: PerformanceRow[];
  settings: PerformanceScoringSettings;
}> {
  const { from, to } = resolvePeriod(filters.from, filters.to);
  const settings = await loadPerformanceSettings();
  const empConditions = [
    "(e.status <> 'terminated' OR (e.termination_date IS NOT NULL AND e.termination_date >= $1::date))",
    "e.joined_at <= $2::date",
  ];
  const empValues: unknown[] = [from, to];
  if (filters.department) {
    empValues.push(filters.department);
    empConditions.push(`e.department = $${empValues.length}`);
  }
  const employees = await query<{
    id: string;
    employee_code: string | null;
    full_name: string;
    department: string | null;
    designation: string | null;
    status: string;
  }>(
    `SELECT e.id, e.employee_code, u.full_name, e.department, e.designation, e.status
     FROM employees e JOIN users u ON u.id = e.user_id
     WHERE ${empConditions.join(" AND ")}
     ORDER BY u.full_name ASC`,
    empValues,
  );

  const [attendanceRes, schedulesRes, leavesRes] = await Promise.all([
    query<AttendanceAgg>(
      `SELECT employee_id,
              COUNT(*)::int AS total_records,
              COUNT(*) FILTER (WHERE status = 'present')::int AS present_days,
              COUNT(*) FILTER (WHERE status = 'late')::int AS late_days,
              COUNT(*) FILTER (WHERE status = 'early_leave')::int AS early_leave_days,
              COUNT(*) FILTER (WHERE status = 'late_and_early')::int AS late_and_early_days,
              COUNT(*) FILTER (WHERE status = 'half_day')::int AS half_days,
              COUNT(*) FILTER (WHERE status = 'absent')::int AS absent_days,
              COALESCE(SUM(late_minutes), 0)::int AS total_late_minutes,
              COALESCE(SUM(early_leave_minutes), 0)::int AS total_early_minutes,
              COALESCE(SUM(overtime_minutes), 0)::int AS overtime_minutes,
              COALESCE(SUM(worked_minutes), 0)::int AS worked_minutes
       FROM attendance_records
       WHERE work_date >= $1::date AND work_date <= $2::date
       GROUP BY employee_id`,
      [from, to],
    ),
    query<{ employee_id: string; scheduled_days: number }>(
      `SELECT employee_id, COUNT(*)::int AS scheduled_days
       FROM employee_schedules
       WHERE work_date >= $1::date AND work_date <= $2::date
         AND status IN ('assigned','worked','attempt','absent','completed')
       GROUP BY employee_id`,
      [from, to],
    ),
    query<{ employee_id: string; leave_days: number }>(
      `SELECT employee_id,
              COALESCE(SUM(GREATEST(0, LEAST(end_date, $2::date) - GREATEST(start_date, $1::date) + 1)), 0)::int AS leave_days
       FROM leave_requests
       WHERE status = 'approved' AND end_date >= $1::date AND start_date <= $2::date
       GROUP BY employee_id`,
      [from, to],
    ),
  ]);

  const attendanceMap = new Map(attendanceRes.rows.map((r) => [r.employee_id, r]));
  const scheduleMap = new Map(schedulesRes.rows.map((r) => [r.employee_id, Number(r.scheduled_days)]));
  const leaveMap = new Map(leavesRes.rows.map((r) => [r.employee_id, Number(r.leave_days)]));

  const rows: PerformanceRow[] = employees.rows.map((emp) => {
    const a = attendanceMap.get(emp.id);
    const present = Number(a?.present_days ?? 0);
    const late = Number(a?.late_days ?? 0);
    const early = Number(a?.early_leave_days ?? 0);
    const lateAndEarly = Number(a?.late_and_early_days ?? 0);
    const half = Number(a?.half_days ?? 0);
    const absent = Number(a?.absent_days ?? 0);
    const totalRecords = Number(a?.total_records ?? 0);
    const scheduled = scheduleMap.get(emp.id) ?? 0;
    const expected = Math.max(scheduled, totalRecords, 1);
    const weightedPresent = present + (late + early) * 0.85 + lateAndEarly * 0.7 + half * 0.5;
    const attendanceRate = Math.min(100, round2((weightedPresent / expected) * 100));
    const attended = Math.max(0, totalRecords - absent);
    const lateOccurrences = late + early + lateAndEarly;
    const onTimeAttended = Math.max(0, attended - lateOccurrences);
    const punctualityRate =
      attended > 0 ? Math.max(0, Math.min(100, round2((onTimeAttended / attended) * 100))) : 100;
    const overtimeMinutes = Number(a?.overtime_minutes ?? 0);
    const overtimeScore = Math.min(
      100,
      round2((overtimeMinutes / 60) * settings.overtime_points_per_hour),
    );
    const score = round2(
      attendanceRate * settings.attendance_weight +
        punctualityRate * settings.punctuality_weight +
        overtimeScore * settings.overtime_weight,
    );

    return {
      employee_id: emp.id,
      employee_code: emp.employee_code,
      full_name: emp.full_name,
      department: emp.department,
      designation: emp.designation,
      status: emp.status,
      attendance_records: totalRecords,
      scheduled_days: scheduled,
      present_days: present,
      late_days: late,
      early_leave_days: early,
      late_and_early_days: lateAndEarly,
      half_days: half,
      absent_days: absent,
      total_late_minutes: Number(a?.total_late_minutes ?? 0),
      total_early_minutes: Number(a?.total_early_minutes ?? 0),
      overtime_minutes: overtimeMinutes,
      worked_minutes: Number(a?.worked_minutes ?? 0),
      approved_leave_days: leaveMap.get(emp.id) ?? 0,
      score,
      rank: 0,
      breakdown: {
        attendance_rate: attendanceRate,
        punctuality_rate: punctualityRate,
        overtime_score: overtimeScore,
        weights: scoringWeights(settings),
        overtime_points_per_hour: settings.overtime_points_per_hour,
      },
    };
  });

  rows.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.breakdown.attendance_rate !== a.breakdown.attendance_rate) {
      return b.breakdown.attendance_rate - a.breakdown.attendance_rate;
    }
    if (b.present_days !== a.present_days) return b.present_days - a.present_days;
    return a.full_name.localeCompare(b.full_name);
  });
  rows.forEach((row, index) => {
    row.rank = index + 1;
  });

  return { from, to, rows, settings };
}

export const HrmInsightsService = {
  /* ----------------------------- Dashboards ----------------------------- */
  async getAdminDashboard() {
    const today = todayDhaka();
    const [
      employeeStatsRes,
      attendanceTodayRes,
      departmentsRes,
      pendingLeaveRes,
      pendingExchangeRes,
      upcomingHolidaysRes,
      latestRunsRes,
      recentActivity,
      notificationsRes,
    ] = await Promise.all([
      query<{
        total: number;
        active: number;
        on_leave: number;
        terminated: number;
        new_this_month: number;
      }>(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status = 'active')::int AS active,
                COUNT(*) FILTER (WHERE status = 'on_leave')::int AS on_leave,
                COUNT(*) FILTER (WHERE status = 'terminated')::int AS terminated,
                COUNT(*) FILTER (WHERE joined_at >= date_trunc('month', $1::date))::int AS new_this_month
         FROM employees`,
        [today],
      ),
      query<{
        clocked_in: number;
        present_like: number;
        late: number;
        absent: number;
        half_day: number;
        open_clock_ins: number;
      }>(
        `SELECT COUNT(*)::int AS clocked_in,
                COUNT(*) FILTER (WHERE status IN ('present','late','early_leave','late_and_early'))::int AS present_like,
                COUNT(*) FILTER (WHERE status IN ('late','late_and_early'))::int AS late,
                COUNT(*) FILTER (WHERE status = 'absent')::int AS absent,
                COUNT(*) FILTER (WHERE status = 'half_day')::int AS half_day,
                COUNT(*) FILTER (WHERE clock_out_at IS NULL)::int AS open_clock_ins
         FROM attendance_records
         WHERE work_date = $1::date`,
        [today],
      ),
      query<{ department: string; count: number }>(
        `SELECT COALESCE(NULLIF(department, ''), 'Unassigned') AS department, COUNT(*)::int AS count
         FROM employees
         WHERE status <> 'terminated'
         GROUP BY 1
         ORDER BY count DESC, department ASC
         LIMIT 10`,
      ),
      query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM leave_requests WHERE status = 'pending'",
      ),
      query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM shift_exchange_requests WHERE status IN ('pending_target','pending_approval')",
      ),
      query<{
        id: string;
        holiday_date: string;
        name: string;
        is_paid: boolean;
      }>(
        `SELECT id, holiday_date, name, is_paid FROM holidays
         WHERE holiday_date >= $1::date
         ORDER BY holiday_date ASC
         LIMIT 5`,
        [today],
      ),
      query<{
        id: string;
        period_year: number;
        period_month: number;
        status: string;
        currency: string;
        total_net: string;
        pay_date: string;
      }>(
        `SELECT id, period_year, period_month, status, currency, total_net, pay_date
         FROM payroll_runs
         ORDER BY period_year DESC, period_month DESC
         LIMIT 5`,
      ),
      HrmActivityModel.listAudit({ page: 1, limit: 8 }),
      query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM notifications WHERE read_at IS NULL",
      ),
    ]);

    return {
      date: today,
      employees: employeeStatsRes.rows[0] ?? {
        total: 0,
        active: 0,
        on_leave: 0,
        terminated: 0,
        new_this_month: 0,
      },
      attendance_today: attendanceTodayRes.rows[0] ?? {
        clocked_in: 0,
        present_like: 0,
        late: 0,
        absent: 0,
        half_day: 0,
        open_clock_ins: 0,
      },
      departments: departmentsRes.rows,
      pending_leave_requests: pendingLeaveRes.rows[0]?.count ?? 0,
      pending_shift_exchanges: pendingExchangeRes.rows[0]?.count ?? 0,
      upcoming_holidays: upcomingHolidaysRes.rows,
      latest_payroll_runs: latestRunsRes.rows,
      recent_activity: recentActivity.logs,
      unread_notifications: notificationsRes.rows[0]?.count ?? 0,
    };
  },

  async getEmployeeDashboard(employeeId: string, userId: string) {
    const today = todayDhaka();
    const year = Number(today.slice(0, 4));
    const month = Number(today.slice(5, 7));
    const monthStart = `${today.slice(0, 8)}01`;
    const monthEnd = `${today.slice(0, 8)}${String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, "0")}`;
    const employee = await HrmEmployeeModel.findByIdWithUser(employeeId);
    if (!employee) throw new AppError("Employee profile not found.", 404);
    const employeeRecord = await HrmEmployeeModel.findById(employeeId);
    if (!employeeRecord) throw new AppError("Employee profile not found.", 404);
    // Effective work configuration and today's resolved shift come from the
    // same resolver attendance and payroll use, so the dashboard always shows
    // the employee's actual schedule (including custom start/end/break).
    const todayCalendar = await resolveScheduleCalendar(employeeRecord, today, today);
    const todayDay = todayCalendar.byDate.get(today) ?? null;
    const todaySchedule = getExpectedScheduleFromCalendarDay(todayDay);
    const workConfig = todayCalendar.config;
    const fourteenDayCalendar = await resolveScheduleCalendar(
      employeeRecord,
      today,
      addDays(today, 14),
    );

    const [
      recentAttendance,
      todayAttendanceRes,
      pendingLeaveCountRes,
      pendingExchangeCountRes,
      payslips,
      leaveBalances,
      activity,
      unreadCount,
      monthlyAttendanceRes,
      salaryHistory,
      performanceData,
      sessionSummary,
    ] = await Promise.all([
      HrmWorkforceModel.listAttendance({
        employeeId,
        page: 1,
        limit: 7,
      }),
      HrmWorkforceModel.findAttendanceByEmployeeDate(employeeId, today),
      query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM leave_requests WHERE employee_id = $1 AND status = 'pending'",
        [employeeId],
      ),
      query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM shift_exchange_requests
         WHERE (requester_employee_id = $1 OR target_employee_id = $1)
           AND status IN ('pending_target','pending_approval')`,
        [employeeId],
      ),
      HrmPayrollModel.listEmployeePayslips(employeeId),
      HrmLeaveService.getBalances(employeeId, year, userId),
      HrmActivityModel.listAudit({
        selfUserId: userId,
        selfEmployeeId: employeeId,
        page: 1,
        limit: 6,
      }),
      HrmActivityModel.unreadNotificationCount(userId),
      query<{
        total_records: number;
        present_days: number;
        late_days: number;
        early_leave_days: number;
        late_and_early_days: number;
        half_days: number;
        absent_days: number;
        total_late_minutes: number;
        total_late_seconds: number;
        overtime_minutes: number;
        worked_minutes: number;
        worked_seconds: number;
      }>(
        `SELECT
           COUNT(*)::int AS total_records,
           COUNT(*) FILTER (WHERE status = 'present')::int AS present_days,
           COUNT(*) FILTER (WHERE status IN ('late','late_and_early'))::int AS late_days,
           COUNT(*) FILTER (WHERE status IN ('early_leave','late_and_early'))::int AS early_leave_days,
           COUNT(*) FILTER (WHERE status = 'late_and_early')::int AS late_and_early_days,
           COUNT(*) FILTER (WHERE status = 'half_day')::int AS half_days,
           COUNT(*) FILTER (WHERE status = 'absent')::int AS absent_days,
           COALESCE(SUM(late_minutes), 0)::int AS total_late_minutes,
           COALESCE(SUM(late_seconds), 0)::int AS total_late_seconds,
           COALESCE(SUM(overtime_minutes), 0)::int AS overtime_minutes,
           COALESCE(SUM(worked_minutes), 0)::int AS worked_minutes,
           COALESCE(SUM(worked_seconds), 0)::int AS worked_seconds
         FROM attendance_records
         WHERE employee_id = $1 AND work_date >= $2::date AND work_date <= $3::date`,
        [employeeId, monthStart, monthEnd],
      ),
      HrmEmployeeModel.listSalaryRevisions(employeeId).then((res) => res.revisions),
      computePerformanceRows({ from: monthStart, to: monthEnd }).catch(() => null),
      HrmActivityModel.sessionSummaryForUser(userId).catch(() => null),
    ]);

    const monthlyAttendance = monthlyAttendanceRes.rows[0] ?? {
      total_records: 0,
      present_days: 0,
      late_days: 0,
      early_leave_days: 0,
      late_and_early_days: 0,
      half_days: 0,
      absent_days: 0,
      total_late_minutes: 0,
      total_late_seconds: 0,
      overtime_minutes: 0,
      worked_minutes: 0,
      worked_seconds: 0,
    };
    const performanceRow = performanceData?.rows.find((row) => row.employee_id === employeeId) ?? null;
    const performance = performanceRow
      ? {
          period: { from: monthStart, to: monthEnd },
          rank: performanceRow.rank,
          total_employees: performanceData?.rows.length ?? 0,
          score: performanceRow.score,
          breakdown: performanceRow.breakdown,
          scoring: performanceData
            ? {
                weights: scoringWeights(performanceData.settings),
                overtime_points_per_hour: performanceData.settings.overtime_points_per_hour,
              }
            : null,
        }
      : null;

    const upcomingSchedules = fourteenDayCalendar.days
      .map((day) => ({ day, expected: getExpectedScheduleFromCalendarDay(day) }))
      .filter(
        (item): item is { day: (typeof fourteenDayCalendar.days)[number]; expected: NonNullable<typeof item.expected> } =>
          Boolean(item.expected) && item.expected!.status === "assigned",
      )
      .map(({ day, expected }) => ({
        id: expected.scheduleId ?? `derived-${day.date}`,
        employee_id: employeeId,
        shift_id: expected.shiftId,
        work_date: day.date,
        scheduled_start: expected.scheduledStart,
        scheduled_end: expected.scheduledEnd,
        status: expected.status,
        shift_name: expected.shiftName,
        break_minutes: expected.breakMinutes,
        crosses_midnight: expected.crossesMidnight,
        source: expected.source,
        is_derived: !expected.scheduleId,
      }));

    return {
      date: today,
      fiscal_year: year,
      employee,
      work_config: {
        employment_type: workConfig.employmentType,
        working_days: workConfig.workingDays,
        weekend_days: workConfig.weekendDays,
        effective_shift: workConfig.shift,
      },
      today_schedule: todaySchedule,
      today_is_working_day: todayDay
        ? todaySchedule !== null || Boolean(todayDay.explicitActive)
        : null,
      today_note: todayDay?.isHoliday && !todayDay.explicitExchange
        ? `Holiday: ${todayDay.holiday?.name ?? "Company holiday"}`
        : todayDay?.fullDayLeave && !todayDay.explicitExchange
          ? `On approved leave: ${todayDay.leaveTypeName ?? "Leave"}`
          : todayDay?.explicitCancelled
            ? "Today's shift was cancelled."
            : todayDay?.explicitSwapped
              ? "Today's shift was exchanged away."
              : null,
      month_period: { from: monthStart, to: monthEnd },
      monthly_attendance: monthlyAttendance,
      performance,
      salary_history: salaryHistory,
      current_salary: salaryHistory[0] ?? null,
      latest_payslip_breakdown: payslips[0]?.calculation_breakdown ?? null,
      session_summary: sessionSummary,
      today_attendance: todayAttendanceRes,
      upcoming_schedules: upcomingSchedules.slice(0, 8),
      recent_attendance: recentAttendance.records,
      leave_balances: leaveBalances,
      pending_leave_requests: pendingLeaveCountRes.rows[0]?.count ?? 0,
      pending_shift_exchanges: pendingExchangeCountRes.rows[0]?.count ?? 0,
      latest_payslip: payslips[0] ?? null,
      payslip_count: payslips.length,
      recent_activity: activity.logs,
      unread_notifications: unreadCount,
    };
  },

  /* --------------------------- Performance ----------------------------- */
  async getPerformanceLeaderboard(filters: {
    from?: string;
    to?: string;
    department?: string;
    limit?: number;
  }) {
    const { from, to, rows, settings } = await computePerformanceRows(filters);
    const limit = filters.limit ?? 20;
    const top = rows.slice(0, limit);
    const averageScore =
      rows.length > 0 ? round2(rows.reduce((sum, r) => sum + r.score, 0) / rows.length) : 0;
    return {
      period: { from, to },
      total_employees: rows.length,
      average_score: averageScore,
      scoring: {
        weights: scoringWeights(settings),
        overtime_points_per_hour: settings.overtime_points_per_hour,
        updated_at: settings.updated_at ?? null,
        formula:
          "score = attendance_rate × attendance_weight + punctuality_rate × punctuality_weight + min(100, overtime_hours × overtime_points_per_hour) × overtime_weight",
      },
      leaderboard: top,
    };
  },

  async getPerformanceSettings(): Promise<PerformanceScoringSettings> {
    return loadPerformanceSettings();
  },

  async updatePerformanceSettings(
    input: {
      attendance_weight: number;
      punctuality_weight: number;
      overtime_weight: number;
      overtime_points_per_hour: number;
    },
    actor: { userId: string; email: string; employeeId?: string | null; ipAddress?: string | null; userAgent?: string | null },
  ): Promise<PerformanceScoringSettings> {
    const previous = await loadPerformanceSettings();
    const { rows } = await query<{
      attendance_weight: string;
      punctuality_weight: string;
      overtime_weight: string;
      overtime_points_per_hour: string;
      updated_at: string;
      updated_by: string | null;
    }>(
      `INSERT INTO hrm_performance_settings
         (id, attendance_weight, punctuality_weight, overtime_weight, overtime_points_per_hour, updated_by, updated_at)
       VALUES (1, $1, $2, $3, $4, $5, NOW())
       ON CONFLICT (id) DO UPDATE SET
         attendance_weight = EXCLUDED.attendance_weight,
         punctuality_weight = EXCLUDED.punctuality_weight,
         overtime_weight = EXCLUDED.overtime_weight,
         overtime_points_per_hour = EXCLUDED.overtime_points_per_hour,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()
       RETURNING attendance_weight, punctuality_weight, overtime_weight,
                 overtime_points_per_hour, updated_at, updated_by`,
      [
        input.attendance_weight,
        input.punctuality_weight,
        input.overtime_weight,
        input.overtime_points_per_hour,
        actor.userId,
      ],
    );
    const row = rows[0];
    const next: PerformanceScoringSettings = {
      attendance_weight: Number(row.attendance_weight),
      punctuality_weight: Number(row.punctuality_weight),
      overtime_weight: Number(row.overtime_weight),
      overtime_points_per_hour: Number(row.overtime_points_per_hour),
      updated_at: row.updated_at,
      updated_by: row.updated_by,
    };
    await HrmActivityModel.insertAudit({
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId ?? null,
      actorEmail: actor.email,
      action: "performance.settings_updated",
      entityType: "performance_settings",
      entityId: "1",
      oldValues: previous,
      newValues: next,
      ipAddress: actor.ipAddress ?? null,
      userAgent: actor.userAgent ?? null,
    });
    return next;
  },

  async getEmployeePerformance(
    employeeId: string,
    filters: { from?: string; to?: string },
  ) {
    const { from, to, rows, settings } = await computePerformanceRows(filters);
    const row = rows.find((r) => r.employee_id === employeeId);
    return {
      period: { from, to },
      employee_id: employeeId,
      scoring: {
        weights: scoringWeights(settings),
        overtime_points_per_hour: settings.overtime_points_per_hour,
      },
      performance: row ?? null,
    };
  },

  /* ------------------------------ Activity ----------------------------- */
  async listAdminActivity(filters: {
    actor_user_id?: string;
    entity_type?: string;
    entity_id?: string;
    action?: string;
    from?: string;
    to?: string;
    page: number;
    limit: number;
  }) {
    const [audit, sessions, sessionSummary] = await Promise.all([
      HrmActivityModel.listAudit({
        actorUserId: filters.actor_user_id,
        entityType: filters.entity_type,
        entityId: filters.entity_id,
        action: filters.action,
        from: filters.from,
        to: filters.to,
        page: filters.page,
        limit: filters.limit,
      }),
      HrmActivityModel.listSessions({
        userId: filters.actor_user_id,
        from: filters.from,
        to: filters.to,
        page: 1,
        limit: 50,
      }),
      HrmActivityModel.sessionSummaryAll({ from: filters.from, to: filters.to }),
    ]);
    return {
      ...audit,
      sessions: sessions.sessions,
      session_total: sessions.total,
      session_summary: sessionSummary,
    };
  },

  async listEmployeeActivity(
    employeeId: string,
    userId: string,
    filters: {
      entity_type?: string;
      action?: string;
      from?: string;
      to?: string;
      page: number;
      limit: number;
    },
  ) {
    const [audit, sessions, sessionSummary] = await Promise.all([
      HrmActivityModel.listAudit({
        selfUserId: userId,
        selfEmployeeId: employeeId,
        entityType: filters.entity_type,
        action: filters.action,
        from: filters.from,
        to: filters.to,
        page: filters.page,
        limit: filters.limit,
      }),
      HrmActivityModel.listSessions({
        userId,
        from: filters.from,
        to: filters.to,
        page: 1,
        limit: 20,
      }),
      HrmActivityModel.sessionSummaryForUser(userId),
    ]);
    return {
      ...audit,
      sessions: sessions.sessions,
      session_total: sessions.total,
      session_summary: sessionSummary,
    };
  },

  /* --------------------------- Notifications --------------------------- */
  async listNotifications(userId: string, limit: number) {
    const [items, unread] = await Promise.all([
      HrmActivityModel.listNotifications(userId, limit),
      HrmActivityModel.unreadNotificationCount(userId),
    ]);
    return { notifications: items, unread_count: unread };
  },

  async markNotificationRead(userId: string, id: string) {
    const notification = await HrmActivityModel.markNotificationRead(userId, id);
    if (!notification) throw new AppError("Notification not found.", 404);
    return notification;
  },

  async markAllNotificationsRead(userId: string) {
    await HrmActivityModel.markAllNotificationsRead(userId);
    return { read: true };
  },
};
