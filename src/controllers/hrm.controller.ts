import type { Request, Response } from "express";
import { HrmDepartmentService } from "../services/hrm/department.service";
import { HrmEmployeeService } from "../services/hrm/employee.service";
import { HrmLeaveService } from "../services/hrm/leave.service";
import { HrmPayrollService } from "../services/hrm/payroll.service";
import { HrmShiftExchangeService } from "../services/hrm/shift-exchange.service";
import { HrmInsightsService } from "../services/hrm/insights.service";
import { HrmWorkforceService } from "../services/hrm/workforce.service";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import { getActor, paginationMeta } from "./hrm.helpers";
import type {
  BulkScheduleInput,
  CreateAdminLeaveRequestInput,
  CreateAttendanceInput,
  CreateDepartmentInput,
  CreateEmployeeInput,
  CreateHolidayInput,
  CreateLeaveTypeInput,
  CreatePayrollAdjustmentInput,
  CreatePayrollPolicyInput,
  CreatePayrollRunInput,
  CreatePayoutInput,
  CreateScheduleInput,
  CreateShiftInput,
  CreateShiftExchangeInput,
  CreateSpecialWorkingDayInput,
  PerformanceSettingsInput,
  ReplacePermissionsInput,
  SalaryRevisionInput,
  UpdateAttendanceInput,
  UpdateDepartmentInput,
  UpdateEmployeeInput,
  UpdateHolidayInput,
  UpdateLeaveTypeInput,
  UpdateSpecialWorkingDayInput,
} from "../validators/hrm.validator";
import {
  auditQuerySchema,
  cancelLeaveBodySchema,
  cancelPayoutBodySchema,
  cancelShiftExchangeBodySchema,
  createAdminLeaveRequestBodySchema,
  createAttendanceBodySchema,
  createEmployeeBodySchema,
  createHolidayBodySchema,
  createLeaveTypeBodySchema,
  createPayrollAdjustmentBodySchema,
  createPayrollPolicyBodySchema,
  createPayrollRunBodySchema,
  createPayoutBodySchema,
  createScheduleBodySchema,
  createShiftBodySchema,
  createShiftExchangeBodySchema,
  createSpecialWorkingDayBodySchema,
  bulkScheduleBodySchema,
  decisionNoteBodySchema,
  listAttendanceQuerySchema,
  listEmployeesQuerySchema,
  listHolidaysQuerySchema,
  listSpecialWorkingDaysQuerySchema,
  listDepartmentsQuerySchema,
  listLeaveRequestsQuerySchema,
  salaryHistoryQuerySchema,
  listPayrollRunsQuerySchema,
  listPayoutsQuerySchema,
  listSchedulesQuerySchema,
  listShiftExchangesQuerySchema,
  leaveBalanceQuerySchema,
  adjustLeaveBalanceBodySchema,
  shiftExchangeDecisionBodySchema,
  performanceQuerySchema,
  performanceSettingsBodySchema,
  replacePermissionsBodySchema,
  salaryRevisionBodySchema,
  updateAttendanceBodySchema,
  updateEmployeeBodySchema,
  updateHolidayBodySchema,
  updateLeaveTypeBodySchema,
  updateScheduleBodySchema,
  updateShiftBodySchema,
  updateSpecialWorkingDayBodySchema,
  listNotificationsQuerySchema,
} from "../validators/hrm.validator";

export const HrmController = {
  /* ------------------------------ Dashboard ----------------------------- */
  dashboard: asyncHandler(async (_req: Request, res: Response) => {
    const dashboard = await HrmInsightsService.getAdminDashboard();
    return res.status(200).json({ success: true, data: dashboard });
  }),

  performance: asyncHandler(async (req: Request, res: Response) => {
    const query = performanceQuerySchema.parse(req.query);
    const result = await HrmInsightsService.getPerformanceLeaderboard({
      from: query.from,
      to: query.to,
      department: query.department,
      limit: query.limit,
    });
    return res.status(200).json({ success: true, data: result });
  }),

  activity: asyncHandler(async (req: Request, res: Response) => {
    const query = auditQuerySchema.parse(req.query);
    const result = await HrmInsightsService.listAdminActivity({
      actor_user_id: query.actor_user_id,
      entity_type: query.entity_type,
      entity_id: query.entity_id,
      action: query.action,
      from: query.from,
      to: query.to,
      page: query.page,
      limit: query.limit,
    });
    return res.status(200).json({
      success: true,
      data: {
        logs: result.logs,
        sessions: result.sessions,
        session_total: result.session_total,
        session_summary: result.session_summary,
        pagination: paginationMeta(query.page, query.limit, result.total),
      },
    });
  }),

  getPerformanceSettings: asyncHandler(async (_req: Request, res: Response) => {
    const settings = await HrmInsightsService.getPerformanceSettings();
    return res.status(200).json({ success: true, data: { settings } });
  }),

  updatePerformanceSettings: asyncHandler(async (req: Request, res: Response) => {
    const body = performanceSettingsBodySchema.parse(req.body);
    const settings = await HrmInsightsService.updatePerformanceSettings(
      body as PerformanceSettingsInput,
      getActor(req),
    );
    return res.status(200).json({
      success: true,
      message: "Performance scoring settings updated.",
      data: { settings },
    });
  }),

  /* ------------------------------ Employees ----------------------------- */
  listEmployees: asyncHandler(async (req: Request, res: Response) => {
    const query = listEmployeesQuerySchema.parse(req.query);
    const { employees, total } = await HrmEmployeeService.list(query);
    return res.status(200).json({
      success: true,
      data: {
        employees,
        pagination: paginationMeta(query.page, query.limit, total),
      },
    });
  }),

  employeeDirectory: asyncHandler(async (_req: Request, res: Response) => {
    const employees = await HrmEmployeeService.listDirectory();
    return res.status(200).json({ success: true, data: { employees } });
  }),

  nextEmployeeCode: asyncHandler(async (_req: Request, res: Response) => {
    const employeeCode = await HrmEmployeeService.previewEmployeeCode();
    return res.status(200).json({ success: true, data: { employee_code: employeeCode } });
  }),

  getEmployee: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const detail = await HrmEmployeeService.getDetail(id);
    return res.status(200).json({ success: true, data: detail });
  }),

  createEmployee: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as CreateEmployeeInput;
    const actor = getActor(req);
    const detail = await HrmEmployeeService.create(body, actor);
    return res.status(201).json({
      success: true,
      message: "Employee created successfully.",
      data: detail,
    });
  }),

  updateEmployee: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = req.body as UpdateEmployeeInput;
    const actor = getActor(req);
    const detail = await HrmEmployeeService.update(id, body, actor);
    return res.status(200).json({
      success: true,
      message: "Employee updated successfully.",
      data: detail,
    });
  }),

  deleteEmployee: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const actor = getActor(req);
    const result = await HrmEmployeeService.remove(id, actor);
    return res.status(200).json({
      success: true,
      message: "Employee profile removed and user demoted to customer.",
      data: result,
    });
  }),

  salaryHistory: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const query = salaryHistoryQuerySchema.parse(req.query);
    if (query.from && query.to && query.from > query.to) {
      throw new AppError("from date must be on or before to date.", 400);
    }
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { revisions, total } = await HrmEmployeeService.getSalaryHistory(id, {
      from: query.from,
      to: query.to,
      changeType: query.change_type,
      department: query.department,
      page,
      limit,
    });
    return res.status(200).json({
      success: true,
      data: {
        salary_history: revisions,
        pagination: paginationMeta(page, limit, total),
      },
    });
  }),

  addSalaryRevision: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = req.body as SalaryRevisionInput;
    const actor = getActor(req);
    const detail = await HrmEmployeeService.addSalaryRevision(id, body, actor);
    const unchanged = Boolean((detail as { unchanged?: boolean }).unchanged);
    return res.status(unchanged ? 200 : 201).json({
      success: true,
      message: unchanged ? "No changes detected." : "Salary revision added successfully.",
      data: detail,
    });
  }),

  getEmployeePermissions: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const result = await HrmEmployeeService.getPermissions(id);
    return res.status(200).json({ success: true, data: result });
  }),

  replaceEmployeePermissions: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = req.body as ReplacePermissionsInput;
    const actor = getActor(req);
    const result = await HrmEmployeeService.replacePermissions(id, body, actor);
    return res.status(200).json({
      success: true,
      message: "Employee permissions updated successfully.",
      data: result,
    });
  }),

  /* ------------------------------ Departments --------------------------- */
  listDepartments: asyncHandler(async (req: Request, res: Response) => {
    const query = listDepartmentsQuerySchema.parse(req.query);
    const { departments, total } = await HrmDepartmentService.listPaginated(query);
    return res.status(200).json({
      success: true,
      data: {
        departments,
        pagination: paginationMeta(query.page, query.limit, total),
      },
    });
  }),

  createDepartment: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as CreateDepartmentInput;
    const department = await HrmDepartmentService.create(body, getActor(req));
    return res.status(201).json({
      success: true,
      message: "Department created successfully.",
      data: { department },
    });
  }),

  updateDepartment: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = req.body as UpdateDepartmentInput;
    const department = await HrmDepartmentService.update(id, body, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Department updated successfully.",
      data: { department },
    });
  }),

  deleteDepartment: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const result = await HrmDepartmentService.remove(id, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Department deleted successfully.",
      data: { result },
    });
  }),

  /* -------------------------------- Shifts ------------------------------ */
  listShifts: asyncHandler(async (req: Request, res: Response) => {
    const activeOnly = String(req.query.active_only ?? "") === "true";
    const shifts = await HrmWorkforceService.listShifts(activeOnly);
    return res.status(200).json({ success: true, data: { shifts } });
  }),

  createShift: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as CreateShiftInput;
    const shift = await HrmWorkforceService.createShift(body, getActor(req));
    return res.status(201).json({
      success: true,
      message: "Shift created successfully.",
      data: { shift },
    });
  }),

  updateShift: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = req.body as Partial<CreateShiftInput>;
    const shift = await HrmWorkforceService.updateShift(id, body, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Shift updated successfully.",
      data: { shift },
    });
  }),

  deleteShift: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const result = await HrmWorkforceService.deleteShift(id, getActor(req));
    return res.status(200).json({
      success: true,
      message:
        result.mode === "deactivated"
          ? "Shift has historical or employee references and was deactivated instead of deleted."
          : "Shift deleted successfully.",
      data: { result },
    });
  }),

  /* ------------------------------ Schedules ----------------------------- */
  listSchedules: asyncHandler(async (req: Request, res: Response) => {
    const query = listSchedulesQuerySchema.parse(req.query);
    const { schedules, total } = await HrmWorkforceService.listSchedules(query);
    return res.status(200).json({
      success: true,
      data: {
        schedules,
        pagination: paginationMeta(query.page, query.limit, total),
      },
    });
  }),

  createSchedule: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as CreateScheduleInput;
    const schedule = await HrmWorkforceService.createSchedule(body, getActor(req));
    return res.status(201).json({
      success: true,
      message: "Schedule created successfully.",
      data: { schedule },
    });
  }),

  bulkSchedule: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as BulkScheduleInput;
    const result = await HrmWorkforceService.bulkSchedule(body, getActor(req));
    return res.status(201).json({
      success: true,
      message: `Scheduled ${result.created} shift(s).`,
      data: result,
    });
  }),

  updateSchedule: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = req.body as { shift_id?: string; work_date?: string };
    const schedule = await HrmWorkforceService.updateSchedule(id, body, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Schedule updated successfully.",
      data: { schedule },
    });
  }),

  cancelSchedule: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const schedule = await HrmWorkforceService.cancelSchedule(id, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Schedule cancelled successfully.",
      data: { schedule },
    });
  }),

  /* ------------------------------ Attendance ---------------------------- */
  listAttendance: asyncHandler(async (req: Request, res: Response) => {
    const query = listAttendanceQuerySchema.parse(req.query);
    const { records, total } = await HrmWorkforceService.listAttendance(query);
    return res.status(200).json({
      success: true,
      data: {
        records,
        pagination: paginationMeta(query.page, query.limit, total),
      },
    });
  }),

  createAttendance: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as CreateAttendanceInput;
    const record = await HrmWorkforceService.createAttendance(body, getActor(req));
    return res.status(201).json({
      success: true,
      message: "Attendance recorded successfully.",
      data: { record },
    });
  }),

  updateAttendance: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = req.body as UpdateAttendanceInput;
    const record = await HrmWorkforceService.updateAttendance(id, body, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Attendance updated successfully.",
      data: { record },
    });
  }),

  deleteAttendance: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const result = await HrmWorkforceService.deleteAttendance(id, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Attendance removed successfully.",
      data: result,
    });
  }),

  /* ------------------------------- Holidays ----------------------------- */
  listHolidays: asyncHandler(async (req: Request, res: Response) => {
    const query = listHolidaysQuerySchema.parse(req.query);
    const holidays = await HrmWorkforceService.listHolidays(query);
    return res.status(200).json({ success: true, data: { holidays } });
  }),

  createHoliday: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as CreateHolidayInput;
    const holiday = await HrmWorkforceService.createHoliday(body, getActor(req));
    return res.status(201).json({
      success: true,
      message: "Holiday created successfully.",
      data: { holiday },
    });
  }),

  updateHoliday: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = req.body as UpdateHolidayInput;
    const holiday = await HrmWorkforceService.updateHoliday(id, body, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Holiday updated successfully.",
      data: { holiday },
    });
  }),

  deleteHoliday: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const result = await HrmWorkforceService.deleteHoliday(id, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Holiday deleted successfully.",
      data: result,
    });
  }),

  /* --------------------------- Special working days ---------------------- */
  listSpecialWorkingDays: asyncHandler(async (req: Request, res: Response) => {
    const query = listSpecialWorkingDaysQuerySchema.parse(req.query);
    const days = await HrmWorkforceService.listSpecialWorkingDays(query);
    return res.status(200).json({ success: true, data: { days } });
  }),

  createSpecialWorkingDay: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as CreateSpecialWorkingDayInput;
    const day = await HrmWorkforceService.createSpecialWorkingDay(body, getActor(req));
    return res.status(201).json({
      success: true,
      message: "Special working day created successfully.",
      data: { day },
    });
  }),

  updateSpecialWorkingDay: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = req.body as UpdateSpecialWorkingDayInput;
    const day = await HrmWorkforceService.updateSpecialWorkingDay(id, body, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Special working day updated successfully.",
      data: { day },
    });
  }),

  deleteSpecialWorkingDay: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const result = await HrmWorkforceService.deleteSpecialWorkingDay(id, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Special working day deleted successfully.",
      data: result,
    });
  }),

  /* --------------------------------- Leave ------------------------------ */
  listLeaveTypes: asyncHandler(async (req: Request, res: Response) => {
    const activeOnly = String(req.query.active_only ?? "") === "true";
    const leave_types = await HrmLeaveService.listLeaveTypes(activeOnly);
    return res.status(200).json({ success: true, data: { leave_types } });
  }),

  createLeaveType: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as CreateLeaveTypeInput;
    const leave_type = await HrmLeaveService.createLeaveType(body, getActor(req));
    return res.status(201).json({
      success: true,
      message: "Leave type created successfully.",
      data: { leave_type },
    });
  }),

  updateLeaveType: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = req.body as UpdateLeaveTypeInput;
    const leave_type = await HrmLeaveService.updateLeaveType(id, body, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Leave type updated successfully.",
      data: { leave_type },
    });
  }),

  getLeaveBalances: asyncHandler(async (req: Request, res: Response) => {
    const query = leaveBalanceQuerySchema.parse(req.query);
    if (!query.employee_id) throw new AppError("employee_id query parameter is required.", 400);
    const year = query.year ?? Number(new Date().toISOString().slice(0, 4));
    const balances = await HrmLeaveService.getBalances(
      query.employee_id,
      year,
      getActor(req).userId,
    );
    return res.status(200).json({ success: true, data: { year, balances } });
  }),

  adjustLeaveBalance: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as {
      employee_id: string;
      leave_type_id: string;
      year: number;
      days: number;
      note: string;
    };
    const balances = await HrmLeaveService.adjustBalance(body, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Leave balance adjusted successfully.",
      data: { year: body.year, balances },
    });
  }),

  listLeaveRequests: asyncHandler(async (req: Request, res: Response) => {
    const query = listLeaveRequestsQuerySchema.parse(req.query);
    const { requests, total } = await HrmLeaveService.listRequests(query);
    return res.status(200).json({
      success: true,
      data: {
        requests,
        pagination: paginationMeta(query.page, query.limit, total),
      },
    });
  }),

  getLeaveRequest: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const request = await HrmLeaveService.getRequest(id);
    return res.status(200).json({ success: true, data: { request } });
  }),

  createAdminLeaveRequest: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as CreateAdminLeaveRequestInput;
    const request = await HrmLeaveService.createAdminRequest(body, getActor(req));
    return res.status(201).json({
      success: true,
      message: "Leave request created successfully.",
      data: { request },
    });
  }),

  approveLeaveRequest: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = decisionNoteBodySchema.parse(req.body ?? {});
    const request = await HrmLeaveService.reviewRequest(id, "approve", body.decision_note, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Leave request approved successfully.",
      data: { request },
    });
  }),

  rejectLeaveRequest: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = decisionNoteBodySchema.parse(req.body ?? {});
    const request = await HrmLeaveService.reviewRequest(id, "reject", body.decision_note, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Leave request rejected.",
      data: { request },
    });
  }),

  cancelLeaveRequest: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = cancelLeaveBodySchema.parse(req.body ?? {});
    const request = await HrmLeaveService.cancelRequest(id, body.reason, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Leave request cancelled successfully.",
      data: { request },
    });
  }),

  /* --------------------------- Shift exchange --------------------------- */
  previewShiftToken: asyncHandler(async (req: Request, res: Response) => {
    const token = req.params.token as string;
    const result = await HrmShiftExchangeService.previewByToken(token, req.user!.sub);
    return res.status(200).json({ success: true, data: result });
  }),

  respondShiftToken: asyncHandler(async (req: Request, res: Response) => {
    const token = req.params.token as string;
    const body = req.body as { action: "accept" | "reject" | "approve"; note?: string };
    const request = await HrmShiftExchangeService.respondByToken(
      token,
      body.action,
      body.note,
      getActor(req),
    );
    return res.status(200).json({
      success: true,
      message:
        body.action === "reject"
          ? "Shift exchange rejected."
          : "Shift exchange response recorded successfully.",
      data: { request },
    });
  }),

  listShiftExchanges: asyncHandler(async (req: Request, res: Response) => {
    const query = listShiftExchangesQuerySchema.parse(req.query);
    const { requests, total } = await HrmShiftExchangeService.list(query);
    return res.status(200).json({
      success: true,
      data: {
        requests,
        pagination: paginationMeta(query.page, query.limit, total),
      },
    });
  }),

  getShiftExchange: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const request = await HrmShiftExchangeService.getDetail(id);
    return res.status(200).json({ success: true, data: { request } });
  }),

  decideShiftExchange: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = req.body as { decision: "approve" | "reject"; note?: string };
    const request = await HrmShiftExchangeService.approverDecision(
      id,
      body.decision,
      body.note,
      getActor(req),
    );
    return res.status(200).json({
      success: true,
      message: "Shift exchange decision recorded successfully.",
      data: { request },
    });
  }),

  cancelShiftExchange: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = cancelShiftExchangeBodySchema.parse(req.body ?? {});
    const request = await HrmShiftExchangeService.cancel(
      id,
      body.reason,
      {},
      getActor(req),
    );
    return res.status(200).json({
      success: true,
      message: "Shift exchange request cancelled successfully.",
      data: { request },
    });
  }),

  /* ------------------------------- Payroll ------------------------------ */
  listPayrollPolicies: asyncHandler(async (_req: Request, res: Response) => {
    const policies = await HrmPayrollService.listPolicies();
    return res.status(200).json({ success: true, data: { policies } });
  }),

  createPayrollPolicy: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as CreatePayrollPolicyInput;
    const policy = await HrmPayrollService.createPolicy(body, getActor(req));
    return res.status(201).json({
      success: true,
      message: "Payroll policy created successfully.",
      data: { policy },
    });
  }),

  listPayrollRuns: asyncHandler(async (req: Request, res: Response) => {
    const query = listPayrollRunsQuerySchema.parse(req.query);
    const { runs, total } = await HrmPayrollService.listRuns(query);
    return res.status(200).json({
      success: true,
      data: {
        runs,
        pagination: paginationMeta(query.page, query.limit, total),
      },
    });
  }),

  createPayrollRun: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as CreatePayrollRunInput;
    const detail = await HrmPayrollService.createRun(body, getActor(req));
    return res.status(201).json({
      success: true,
      message: "Payroll run created successfully.",
      data: detail,
    });
  }),

  getPayrollRun: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const detail = await HrmPayrollService.getRunDetail(id);
    return res.status(200).json({ success: true, data: detail });
  }),

  calculatePayrollRun: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const detail = await HrmPayrollService.calculateRun(id, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Payroll run calculated successfully.",
      data: detail,
    });
  }),

  approvePayrollRun: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const detail = await HrmPayrollService.approveRun(id, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Payroll run approved successfully.",
      data: detail,
    });
  }),

  cancelPayrollRun: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const detail = await HrmPayrollService.cancelRun(id, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Payroll run cancelled successfully.",
      data: detail,
    });
  }),

  deletePayrollRun: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const result = await HrmPayrollService.deleteRun(id, getActor(req));
    return res.status(200).json({
      success: true,
      message:
        result.mode === "archived"
          ? "Payroll run archived; completed payments were preserved for audit."
          : "Payroll run deleted successfully.",
      data: { result },
    });
  }),

  addPayrollAdjustment: asyncHandler(async (req: Request, res: Response) => {
    const runId = req.params.id as string;
    const body = req.body as CreatePayrollAdjustmentInput;
    const result = await HrmPayrollService.addAdjustment(runId, body, getActor(req));
    return res.status(result.duplicate ? 200 : 201).json({
      success: true,
      message: result.duplicate
        ? "Duplicate adjustment request returned the existing record."
        : "Payroll adjustment added and payroll recalculated.",
      data: result,
    });
  }),

  deletePayrollAdjustment: asyncHandler(async (req: Request, res: Response) => {
    const runId = req.params.id as string;
    const adjustmentId = req.params.adjustmentId as string;
    const detail = await HrmPayrollService.deleteAdjustment(runId, adjustmentId, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Payroll adjustment removed and payroll recalculated.",
      data: detail,
    });
  }),

  listPayoutProviders: asyncHandler(async (_req: Request, res: Response) => {
    const providers = await HrmPayrollService.listProviders();
    return res.status(200).json({ success: true, data: { providers } });
  }),

  listPayouts: asyncHandler(async (req: Request, res: Response) => {
    const query = listPayoutsQuerySchema.parse(req.query);
    const { payouts, total } = await HrmPayrollService.listPayouts(query);
    return res.status(200).json({
      success: true,
      data: {
        payouts,
        pagination: paginationMeta(query.page, query.limit, total),
      },
    });
  }),

  getPayout: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const detail = await HrmPayrollService.getPayoutDetail(id);
    return res.status(200).json({ success: true, data: detail });
  }),

  createPayout: asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as CreatePayoutInput;
    const result = await HrmPayrollService.createPayout(body, getActor(req));
    const provider = result.payout.provider;
    return res.status(result.duplicate ? 200 : 201).json({
      success: true,
      message: result.duplicate
        ? "Duplicate payout request returned the existing payout."
        : provider === "stripe"
          ? "Stripe Checkout Session created. Redirecting to Stripe to complete payment."
          : "Cash payout created and a secure confirmation link was emailed to the employee.",
      data: result,
    });
  }),

  verifyPayout: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const detail = await HrmPayrollService.verifyStripePayout(id, getActor(req));
    const paid = detail.payout.status === "paid";
    return res.status(200).json({
      success: true,
      message: paid
        ? "Stripe payment verified. Payout marked as paid."
        : "Stripe Checkout Session status checked. Payment is not complete yet.",
      data: detail,
    });
  }),

  previewPayoutToken: asyncHandler(async (req: Request, res: Response) => {
    const token = req.params.token as string;
    const result = await HrmPayrollService.previewPayoutToken(token, req.user!.sub);
    return res.status(200).json({ success: true, data: result });
  }),

  confirmPayoutToken: asyncHandler(async (req: Request, res: Response) => {
    const token = req.params.token as string;
    const detail = await HrmPayrollService.confirmPayoutToken(token, getActor(req));
    return res.status(200).json({
      success: true,
      message:
        "Cash payout confirmation recorded. This is an employee confirmation, not a gateway-verified money transfer.",
      data: detail,
    });
  }),

  cancelPayoutToken: asyncHandler(async (req: Request, res: Response) => {
    const token = req.params.token as string;
    const detail = await HrmPayrollService.cancelPayoutToken(token, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Payout cancelled. No payment was made and the confirmation link is no longer valid.",
      data: detail,
    });
  }),

  cancelPayout: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const body = cancelPayoutBodySchema.parse(req.body ?? {});
    const detail = await HrmPayrollService.cancelPayout(id, body.note, getActor(req));
    return res.status(200).json({
      success: true,
      message: "Payout cancelled successfully.",
      data: detail,
    });
  }),

  deletePayout: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const result = await HrmPayrollService.deletePayout(id, getActor(req));
    return res.status(200).json({
      success: true,
      message:
        result.mode === "archived"
          ? "Payout archived; the completed payment and ledger were preserved for audit."
          : "Payout deleted successfully.",
      data: { result },
    });
  }),

  /* ---------------------------- Notifications --------------------------- */
  listNotifications: asyncHandler(async (req: Request, res: Response) => {
    const query = listNotificationsQuerySchema.parse(req.query);
    const result = await HrmInsightsService.listNotifications(getActor(req).userId, query.limit);
    return res.status(200).json({ success: true, data: result });
  }),

  markNotificationRead: asyncHandler(async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const notification = await HrmInsightsService.markNotificationRead(getActor(req).userId, id);
    return res.status(200).json({
      success: true,
      message: "Notification marked as read.",
      data: { notification },
    });
  }),

  markAllNotificationsRead: asyncHandler(async (req: Request, res: Response) => {
    const result = await HrmInsightsService.markAllNotificationsRead(getActor(req).userId);
    return res.status(200).json({
      success: true,
      message: "All notifications marked as read.",
      data: result,
    });
  }),
};

// Keep schema imports type-checked in this module for route parity.
void createEmployeeBodySchema;
void updateEmployeeBodySchema;
void salaryRevisionBodySchema;
void replacePermissionsBodySchema;
void createShiftBodySchema;
void updateShiftBodySchema;
void createScheduleBodySchema;
void bulkScheduleBodySchema;
void updateScheduleBodySchema;
void createAttendanceBodySchema;
void updateAttendanceBodySchema;
void createHolidayBodySchema;
void updateHolidayBodySchema;
void createSpecialWorkingDayBodySchema;
void updateSpecialWorkingDayBodySchema;
void createLeaveTypeBodySchema;
void updateLeaveTypeBodySchema;
void adjustLeaveBalanceBodySchema;
void createAdminLeaveRequestBodySchema;
void createShiftExchangeBodySchema;
void shiftExchangeDecisionBodySchema;
void createPayrollPolicyBodySchema;
void createPayrollRunBodySchema;
void createPayrollAdjustmentBodySchema;
void createPayoutBodySchema;
