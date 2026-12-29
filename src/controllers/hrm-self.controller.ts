import type { Request, Response } from "express";
import { query } from "../config/db";
import { HrmWorkforceModel } from "../models/hrm/workforce.model";
import { HrmEmployeeModel } from "../models/hrm/employee.model";
import { HrmEmployeeService } from "../services/hrm/employee.service";
import { HrmLeaveService } from "../services/hrm/leave.service";
import { HrmPayrollService } from "../services/hrm/payroll.service";
import { HrmShiftExchangeService } from "../services/hrm/shift-exchange.service";
import { HrmWorkforceService } from "../services/hrm/workforce.service";
import { HrmInsightsService } from "../services/hrm/insights.service";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import { addDays, todayDhaka } from "../utils/hrm-date";
import {
  loadEmployeeWorkConfig,
  resolveScheduleCalendar,
} from "../services/hrm/schedule-resolver";
import { getActor, getEmployee, paginationMeta } from "./hrm.helpers";
import {
  listSelfSchedulesQuerySchema,
  selfPerformanceQuerySchema,
} from "../validators/hrm.validator";

export const HrmSelfController = {
  dashboard: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const dashboard = await HrmInsightsService.getEmployeeDashboard(
      employee.id,
      req.user!.sub,
    );
    return res.status(200).json({ success: true, data: dashboard });
  }),

  profile: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const detail = await HrmEmployeeService.getDetail(employee.id);
    return res.status(200).json({ success: true, data: detail });
  }),

  /* ------------------------------ Schedule ------------------------------ */
  listSchedules: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const query = listSelfSchedulesQuerySchema.parse(req.query);
    const today = todayDhaka();
    const from = query.from ?? addDays(today, -31);
    const to = query.to ?? addDays(today, 31);
    if (to < from) throw new AppError("to date must be on or after from date.", 400);

    // Materialise today's applicable schedule (and the next applicable day
    // only after today's scheduled window has ended), then return persisted
    // records only. Never fabricates derived future rows for the whole range.
    await HrmWorkforceService.ensureScheduleRecordsForEmployee(employee);
    const rows = await HrmWorkforceModel.listEmployeeScheduleRowsInRange(
      employee.id,
      from,
      to,
    );
    const schedules = rows
      .map((row) => ({
        ...row,
        is_derived: false,
        source: "explicit",
      }))
      .sort((a, b) => String(a.scheduled_start).localeCompare(String(b.scheduled_start)));
    const offset = (query.page - 1) * query.limit;
    const workConfig = await loadEmployeeWorkConfig(employee);

    return res.status(200).json({
      success: true,
      data: {
        from,
        to,
        schedules: schedules.slice(offset, offset + query.limit),
        pagination: paginationMeta(query.page, query.limit, schedules.length),
        work_config: {
          employment_type: workConfig.employmentType,
          working_days: workConfig.workingDays,
          effective_shift: workConfig.shift,
        },
      },
    });
  }),

  /* ----------------------------- Attendance ----------------------------- */
  clockIn: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const note = (req.body as { note?: string } | undefined)?.note;
    const record = await HrmWorkforceService.selfClockIn(employee, note, getActor(req));
    return res.status(201).json({
      success: true,
      message: "Clocked in successfully.",
      data: { record },
    });
  }),

  clockOut: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const note = (req.body as { note?: string } | undefined)?.note;
    const record = await HrmWorkforceService.selfClockOut(employee, note, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Clocked out successfully.",
      data: { record },
    });
  }),

  listAttendance: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const query = listSelfSchedulesQuerySchema.parse(req.query);
    const { records, total } = await HrmWorkforceService.listAttendance({
      employee_id: employee.id,
      from: query.from,
      to: query.to,
      page: query.page,
      limit: query.limit,
    });
    return res.status(200).json({
      success: true,
      data: {
        records,
        pagination: paginationMeta(query.page, query.limit, total),
      },
    });
  }),

  listHolidays: asyncHandler(async (req: Request, res: Response) => {
    const holidays = await HrmWorkforceService.listHolidays({
      from: typeof req.query.from === "string" ? req.query.from : undefined,
      to: typeof req.query.to === "string" ? req.query.to : undefined,
      year:
        typeof req.query.year === "string" && req.query.year
          ? Number(req.query.year)
          : undefined,
    });
    const special_working_days = await HrmWorkforceService.listSpecialWorkingDays({
      from: typeof req.query.from === "string" ? req.query.from : undefined,
      to: typeof req.query.to === "string" ? req.query.to : undefined,
      year:
        typeof req.query.year === "string" && req.query.year
          ? Number(req.query.year)
          : undefined,
    });
    return res.status(200).json({ success: true, data: { holidays, special_working_days } });
  }),

  /* -------------------------------- Leave ------------------------------- */
  listLeaveTypes: asyncHandler(async (_req: Request, res: Response) => {
    const leave_types = await HrmLeaveService.listLeaveTypes(true);
    return res.status(200).json({ success: true, data: { leave_types } });
  }),

  getLeaveBalances: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const year =
      typeof req.query.year === "string" && req.query.year
        ? Number(req.query.year)
        : Number(todayDhaka().slice(0, 4));
    const balances = await HrmLeaveService.getBalances(employee.id, year, req.user!.sub);
    return res.status(200).json({ success: true, data: { year, balances } });
  }),

  listLeaveRequests: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const { requests, total } = await HrmLeaveService.listRequests({
      employee_id: employee.id,
      status: typeof req.query.status === "string" ? req.query.status : undefined,
      from: typeof req.query.from === "string" ? req.query.from : undefined,
      to: typeof req.query.to === "string" ? req.query.to : undefined,
      page,
      limit,
    });
    return res.status(200).json({
      success: true,
      data: {
        requests,
        pagination: paginationMeta(page, limit, total),
      },
    });
  }),

  createLeaveRequest: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const body = req.body as Parameters<typeof HrmLeaveService.createSelfRequest>[1];
    const request = await HrmLeaveService.createSelfRequest(employee.id, body, getActor(req));
    return res.status(201).json({
      success: true,
      message: "Leave request submitted successfully.",
      data: { request },
    });
  }),

  cancelLeaveRequest: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const id = req.params.id as string;
    const reason = (req.body as { reason?: string } | undefined)?.reason;
    const request = await HrmLeaveService.cancelRequest(id, reason, getActor(req), {
      employeeId: employee.id,
    });
    return res.status(200).json({
      success: true,
      message: "Leave request cancelled successfully.",
      data: { request },
    });
  }),

  /* --------------------------- Shift exchange --------------------------- */
  listDirectory: asyncHandler(async (_req: Request, res: Response) => {
    const employees = await HrmEmployeeModel.listSimpleActive();
    return res.status(200).json({ success: true, data: { employees } });
  }),

  colleagueSchedules: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const targetId = req.params.id as string;
    if (targetId === employee.id) {
      throw new AppError("Select another employee to exchange shifts with.", 400);
    }
    const target = await HrmEmployeeModel.findById(targetId);
    if (!target || target.status === "terminated") {
      throw new AppError("Employee not found.", 404);
    }
    const from = todayDhaka();
    const to = addDays(from, 30);
    const nameRes = await query<{ full_name: string }>(
      "SELECT full_name FROM users WHERE id = $1 LIMIT 1",
      [target.user_id],
    );
    const employeeName = nameRes.rows[0]?.full_name ?? "";
    const calendar = await resolveScheduleCalendar(target, from, to);
    const explicitRows = await HrmWorkforceModel.listEmployeeScheduleRowsInRange(
      targetId,
      from,
      to,
    );
    const explicitById = new Map(explicitRows.map((row) => [row.id, row]));
    // Derived weekly-pattern shifts stay virtual; a concrete row is only
    // written when an exchange request is actually submitted.
    const schedules = calendar.days
      .filter((day) => Boolean(day.resolved))
      .map((day) => {
        const resolved = day.resolved!;
        const explicit = resolved.scheduleId ? explicitById.get(resolved.scheduleId) : undefined;
        if (explicit) {
          return {
            id: explicit.id,
            employee_id: explicit.employee_id,
            employee_name: explicit.employee_name,
            work_date: explicit.work_date,
            shift_id: explicit.shift_id,
            shift_name: explicit.shift_name,
            scheduled_start: resolved.scheduledStart,
            scheduled_end: resolved.scheduledEnd,
            status: explicit.status,
            is_derived: false,
          };
        }
        return {
          id: `derived-${day.date}`,
          employee_id: target.id,
          employee_name: employeeName,
          work_date: day.date,
          shift_id: resolved.shiftId,
          shift_name: resolved.shiftName,
          scheduled_start: resolved.scheduledStart,
          scheduled_end: resolved.scheduledEnd,
          status: resolved.status,
          is_derived: true,
        };
      });
    return res.status(200).json({
      success: true,
      data: { employee: { id: target.id }, from, to, schedules },
    });
  }),

  listShiftExchanges: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const { requests, total } = await HrmWorkforceModel.listShiftExchanges({
      employeeId: employee.id,
      status,
      page,
      limit,
    });
    return res.status(200).json({
      success: true,
      data: {
        requests,
        pagination: paginationMeta(page, limit, total),
      },
    });
  }),

  createShiftExchange: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const body = req.body as Parameters<typeof HrmShiftExchangeService.create>[1];
    const request = await HrmShiftExchangeService.create(employee, body, getActor(req));
    return res.status(201).json({
      success: true,
      message: "Shift exchange request sent successfully.",
      data: { request },
    });
  }),

  cancelShiftExchange: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const id = req.params.id as string;
    const reason = (req.body as { reason?: string } | undefined)?.reason;
    const request = await HrmShiftExchangeService.cancel(
      id,
      reason,
      { employeeId: employee.id },
      getActor(req),
    );
    return res.status(200).json({
      success: true,
      message: "Shift exchange request cancelled successfully.",
      data: { request },
    });
  }),

  /* -------------------------------- Payroll ------------------------------ */
  listPayslips: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const payslips = await HrmPayrollService.listEmployeePayslips(employee.id);
    return res.status(200).json({ success: true, data: { payslips } });
  }),

  getPayslip: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const id = req.params.id as string;
    const payslip = await HrmPayrollService.getEmployeePayslip(employee.id, id);
    return res.status(200).json({ success: true, data: { payslip } });
  }),

  /* ------------------------------ Performance ---------------------------- */
  performance: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const query = selfPerformanceQuerySchema.parse(req.query);
    const performance = await HrmInsightsService.getEmployeePerformance(employee.id, query);
    return res.status(200).json({ success: true, data: performance });
  }),

  activity: asyncHandler(async (req: Request, res: Response) => {
    const employee = getEmployee(req);
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const result = await HrmInsightsService.listEmployeeActivity(
      employee.id,
      req.user!.sub,
      {
        entity_type: typeof req.query.entity_type === "string" ? req.query.entity_type : undefined,
        action: typeof req.query.action === "string" ? req.query.action : undefined,
        from: typeof req.query.from === "string" ? req.query.from : undefined,
        to: typeof req.query.to === "string" ? req.query.to : undefined,
        page,
        limit,
      },
    );
    return res.status(200).json({
      success: true,
      data: {
        logs: result.logs,
        sessions: result.sessions,
        session_total: result.session_total,
        session_summary: result.session_summary,
        pagination: paginationMeta(page, limit, result.total),
      },
    });
  }),

  /* ----------------------------- Notifications --------------------------- */
  listNotifications: asyncHandler(async (req: Request, res: Response) => {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const result = await HrmInsightsService.listNotifications(req.user!.sub, limit);
    return res.status(200).json({ success: true, data: result });
  }),

  markNotificationRead: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const notification = await HrmInsightsService.markNotificationRead(req.user!.sub, id);
    return res.status(200).json({
      success: true,
      message: "Notification marked as read.",
      data: { notification },
    });
  }),

  markAllNotificationsRead: asyncHandler(async (req: Request, res: Response) => {
    const result = await HrmInsightsService.markAllNotificationsRead(req.user!.sub);
    return res.status(200).json({
      success: true,
      message: "All notifications marked as read.",
      data: result,
    });
  }),
};
