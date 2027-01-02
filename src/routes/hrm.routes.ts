import { Router, type RequestHandler } from "express";
import { HrmController } from "../controllers/hrm.controller";
import { HrmSelfController } from "../controllers/hrm-self.controller";
import {
  requireAuth,
  requireEmployeeSelf,
  requirePermission,
  requireRole,
} from "../middlewares/auth.middleware";
import { validateRequest } from "../validators/auth.validator";
import {
  adjustLeaveBalanceBodySchema,
  adjustmentParamsSchema,
  auditQuerySchema,
  bulkScheduleBodySchema,
  cancelLeaveBodySchema,
  cancelPayoutBodySchema,
  cancelShiftExchangeBodySchema,
  createAdminLeaveRequestBodySchema,
  createAttendanceBodySchema,
  createDepartmentBodySchema,
  createEmployeeBodySchema,
  createHolidayBodySchema,
  createLeaveTypeBodySchema,
  createPayrollAdjustmentBodySchema,
  createPayrollPolicyBodySchema,
  createPayrollRunBodySchema,
  createPayoutBodySchema,
  createScheduleBodySchema,
  createSelfLeaveRequestBodySchema,
  createShiftBodySchema,
  createShiftExchangeBodySchema,
  createSpecialWorkingDayBodySchema,
  decisionNoteBodySchema,
  idParamSchema,
  leaveBalanceQuerySchema,
  listAttendanceQuerySchema,
  listDepartmentsQuerySchema,
  salaryHistoryQuerySchema,
  listEmployeesQuerySchema,
  listHolidaysQuerySchema,
  listSpecialWorkingDaysQuerySchema,
  listLeaveRequestsQuerySchema,
  listNotificationsQuerySchema,
  listPayrollRunsQuerySchema,
  listPayoutsQuerySchema,
  listSchedulesQuerySchema,
  listShiftExchangesQuerySchema,
  shiftExchangeDecisionBodySchema,
  performanceQuerySchema,
  performanceSettingsBodySchema,
  replacePermissionsBodySchema,
  salaryRevisionBodySchema,
  selfAttendanceActionBodySchema,
  shiftExchangeCalendarQuerySchema,
  shiftExchangeColleaguesQuerySchema,
  shiftExchangeTokenRespondBodySchema,
  tokenParamSchema,
  updateAttendanceBodySchema,
  updateDepartmentBodySchema,
  updateEmployeeBodySchema,
  updateHolidayBodySchema,
  updateLeaveTypeBodySchema,
  updateScheduleBodySchema,
  updateShiftBodySchema,
  updateSpecialWorkingDayBodySchema,
} from "../validators/hrm.validator";

const router = Router();

const staffOnly = [requireAuth, requireRole("admin", "employee")] as RequestHandler[];

// Every HRM endpoint requires a live, database-backed authenticated account.
// Token-holder endpoints validate recipient ownership inside the service.
router.use(requireAuth);

/* ----------------------- Secure shift token response ---------------------- */
router.get(
  "/shift-tokens/:token",
  validateRequest({ params: tokenParamSchema }),
  HrmController.previewShiftToken,
);
router.post(
  "/shift-tokens/:token/respond",
  validateRequest({
    params: tokenParamSchema,
    body: shiftExchangeTokenRespondBodySchema,
  }),
  HrmController.respondShiftToken,
);

/* --------------------- Secure cash payout token response ------------------ */
router.get(
  "/payout-tokens/:token",
  validateRequest({ params: tokenParamSchema }),
  HrmController.previewPayoutToken,
);
router.post(
  "/payout-tokens/:token/confirm",
  validateRequest({ params: tokenParamSchema }),
  HrmController.confirmPayoutToken,
);
router.post(
  "/payout-tokens/:token/cancel",
  validateRequest({ params: tokenParamSchema }),
  HrmController.cancelPayoutToken,
);

/* ------------------------- Admin / HR staff routes ------------------------ */

router.get(
  "/dashboard",
  requirePermission("hrm_dashboard", "view"),
  HrmController.dashboard,
);
router.get(
  "/performance",
  requirePermission("hrm_performance", "view"),
  validateRequest({ query: performanceQuerySchema }),
  HrmController.performance,
);
router.get(
  "/activity",
  requirePermission("hrm_activity", "view"),
  validateRequest({ query: auditQuerySchema }),
  HrmController.activity,
);
router.get(
  "/performance/settings",
  requirePermission("hrm_performance", "view"),
  HrmController.getPerformanceSettings,
);
router.put(
  "/performance/settings",
  requirePermission("hrm_performance", "update"),
  validateRequest({ body: performanceSettingsBodySchema }),
  HrmController.updatePerformanceSettings,
);

/* Employees */
router.get(
  "/employees",
  requirePermission("hrm_employees", "view"),
  validateRequest({ query: listEmployeesQuerySchema }),
  HrmController.listEmployees,
);
router.get(
  "/employees/directory",
  requirePermission("hrm_employees", "view"),
  HrmController.employeeDirectory,
);
router.get(
  "/employees/next-code",
  requirePermission("hrm_employees", "create"),
  HrmController.nextEmployeeCode,
);
router.post(
  "/employees",
  requirePermission("hrm_employees", "create"),
  validateRequest({ body: createEmployeeBodySchema }),
  HrmController.createEmployee,
);
router.get(
  "/employees/:id",
  requirePermission("hrm_employees", "view"),
  validateRequest({ params: idParamSchema }),
  HrmController.getEmployee,
);
router.patch(
  "/employees/:id",
  requirePermission("hrm_employees", "update"),
  validateRequest({ params: idParamSchema, body: updateEmployeeBodySchema }),
  HrmController.updateEmployee,
);
router.delete(
  "/employees/:id",
  requirePermission("hrm_employees", "delete"),
  validateRequest({ params: idParamSchema }),
  HrmController.deleteEmployee,
);
router.get(
  "/employees/:id/salary-history",
  requirePermission("hrm_employees", "view"),
  validateRequest({ params: idParamSchema, query: salaryHistoryQuerySchema }),
  HrmController.salaryHistory,
);
router.post(
  "/employees/:id/salary-revisions",
  requirePermission("hrm_employees", "update"),
  validateRequest({ params: idParamSchema, body: salaryRevisionBodySchema }),
  HrmController.addSalaryRevision,
);
router.get(
  "/employees/:id/permissions",
  requirePermission("hrm_employees", "view"),
  validateRequest({ params: idParamSchema }),
  HrmController.getEmployeePermissions,
);
router.put(
  "/employees/:id/permissions",
  requirePermission("hrm_employees", "update"),
  validateRequest({ params: idParamSchema, body: replacePermissionsBodySchema }),
  HrmController.replaceEmployeePermissions,
);

/* Departments */
router.get(
  "/departments",
  requirePermission("hrm_employees", "view"),
  validateRequest({ query: listDepartmentsQuerySchema }),
  HrmController.listDepartments,
);
router.post(
  "/departments",
  requirePermission("hrm_employees", "create"),
  validateRequest({ body: createDepartmentBodySchema }),
  HrmController.createDepartment,
);
router.patch(
  "/departments/:id",
  requirePermission("hrm_employees", "update"),
  validateRequest({ params: idParamSchema, body: updateDepartmentBodySchema }),
  HrmController.updateDepartment,
);
router.delete(
  "/departments/:id",
  requirePermission("hrm_employees", "delete"),
  validateRequest({ params: idParamSchema }),
  HrmController.deleteDepartment,
);

/* Shifts, schedules & attendance */
router.get(
  "/shifts",
  requirePermission("hrm_schedules", "view"),
  HrmController.listShifts,
);
router.post(
  "/shifts",
  requirePermission("hrm_schedules", "create"),
  validateRequest({ body: createShiftBodySchema }),
  HrmController.createShift,
);
router.patch(
  "/shifts/:id",
  requirePermission("hrm_schedules", "update"),
  validateRequest({ params: idParamSchema, body: updateShiftBodySchema }),
  HrmController.updateShift,
);
router.delete(
  "/shifts/:id",
  requirePermission("hrm_schedules", "delete"),
  validateRequest({ params: idParamSchema }),
  HrmController.deleteShift,
);

router.get(
  "/schedules",
  requirePermission("hrm_schedules", "view"),
  validateRequest({ query: listSchedulesQuerySchema }),
  HrmController.listSchedules,
);
router.post(
  "/schedules",
  requirePermission("hrm_schedules", "create"),
  validateRequest({ body: createScheduleBodySchema }),
  HrmController.createSchedule,
);
router.post(
  "/schedules/bulk",
  requirePermission("hrm_schedules", "create"),
  validateRequest({ body: bulkScheduleBodySchema }),
  HrmController.bulkSchedule,
);
router.patch(
  "/schedules/:id",
  requirePermission("hrm_schedules", "update"),
  validateRequest({ params: idParamSchema, body: updateScheduleBodySchema }),
  HrmController.updateSchedule,
);
router.delete(
  "/schedules/:id",
  requirePermission("hrm_schedules", "delete"),
  validateRequest({ params: idParamSchema }),
  HrmController.cancelSchedule,
);

router.get(
  "/attendance",
  requirePermission("hrm_attendance", "view"),
  validateRequest({ query: listAttendanceQuerySchema }),
  HrmController.listAttendance,
);
router.post(
  "/attendance",
  requirePermission("hrm_attendance", "create"),
  validateRequest({ body: createAttendanceBodySchema }),
  HrmController.createAttendance,
);
router.patch(
  "/attendance/:id",
  requirePermission("hrm_attendance", "update"),
  validateRequest({ params: idParamSchema, body: updateAttendanceBodySchema }),
  HrmController.updateAttendance,
);
router.delete(
  "/attendance/:id",
  requirePermission("hrm_attendance", "delete"),
  validateRequest({ params: idParamSchema }),
  HrmController.deleteAttendance,
);

/* Holidays & leave */
router.get(
  "/holidays",
  requirePermission("hrm_leave", "view"),
  validateRequest({ query: listHolidaysQuerySchema }),
  HrmController.listHolidays,
);
router.post(
  "/holidays",
  requirePermission("hrm_leave", "create"),
  validateRequest({ body: createHolidayBodySchema }),
  HrmController.createHoliday,
);
router.patch(
  "/holidays/:id",
  requirePermission("hrm_leave", "update"),
  validateRequest({ params: idParamSchema, body: updateHolidayBodySchema }),
  HrmController.updateHoliday,
);
router.delete(
  "/holidays/:id",
  requirePermission("hrm_leave", "delete"),
  validateRequest({ params: idParamSchema }),
  HrmController.deleteHoliday,
);

router.get(
  "/special-working-days",
  requirePermission("hrm_leave", "view"),
  validateRequest({ query: listSpecialWorkingDaysQuerySchema }),
  HrmController.listSpecialWorkingDays,
);
router.post(
  "/special-working-days",
  requirePermission("hrm_leave", "create"),
  validateRequest({ body: createSpecialWorkingDayBodySchema }),
  HrmController.createSpecialWorkingDay,
);
router.patch(
  "/special-working-days/:id",
  requirePermission("hrm_leave", "update"),
  validateRequest({ params: idParamSchema, body: updateSpecialWorkingDayBodySchema }),
  HrmController.updateSpecialWorkingDay,
);
router.delete(
  "/special-working-days/:id",
  requirePermission("hrm_leave", "delete"),
  validateRequest({ params: idParamSchema }),
  HrmController.deleteSpecialWorkingDay,
);

router.get(
  "/leave-types",
  requirePermission("hrm_leave", "view"),
  HrmController.listLeaveTypes,
);
router.post(
  "/leave-types",
  requirePermission("hrm_leave", "create"),
  validateRequest({ body: createLeaveTypeBodySchema }),
  HrmController.createLeaveType,
);
router.patch(
  "/leave-types/:id",
  requirePermission("hrm_leave", "update"),
  validateRequest({ params: idParamSchema, body: updateLeaveTypeBodySchema }),
  HrmController.updateLeaveType,
);

router.get(
  "/leave-balances",
  requirePermission("hrm_leave", "view"),
  validateRequest({ query: leaveBalanceQuerySchema }),
  HrmController.getLeaveBalances,
);
router.post(
  "/leave-balances/adjust",
  requirePermission("hrm_leave", "update"),
  validateRequest({ body: adjustLeaveBalanceBodySchema }),
  HrmController.adjustLeaveBalance,
);

router.get(
  "/leave-requests",
  requirePermission("hrm_leave", "view"),
  validateRequest({ query: listLeaveRequestsQuerySchema }),
  HrmController.listLeaveRequests,
);
router.get(
  "/leave-requests/:id",
  requirePermission("hrm_leave", "view"),
  validateRequest({ params: idParamSchema }),
  HrmController.getLeaveRequest,
);
router.post(
  "/leave-requests",
  requirePermission("hrm_leave", "create"),
  validateRequest({ body: createAdminLeaveRequestBodySchema }),
  HrmController.createAdminLeaveRequest,
);
router.patch(
  "/leave-requests/:id/approve",
  requirePermission("hrm_leave", "update"),
  validateRequest({ params: idParamSchema, body: decisionNoteBodySchema }),
  HrmController.approveLeaveRequest,
);
router.patch(
  "/leave-requests/:id/reject",
  requirePermission("hrm_leave", "update"),
  validateRequest({ params: idParamSchema, body: decisionNoteBodySchema }),
  HrmController.rejectLeaveRequest,
);
router.patch(
  "/leave-requests/:id/cancel",
  requirePermission("hrm_leave", "update"),
  validateRequest({ params: idParamSchema, body: cancelLeaveBodySchema }),
  HrmController.cancelLeaveRequest,
);

/* Shift exchanges (staff management) */
router.get(
  "/shift-exchanges",
  requirePermission("hrm_shift_exchange", "view"),
  validateRequest({ query: listShiftExchangesQuerySchema }),
  HrmController.listShiftExchanges,
);
router.get(
  "/shift-exchanges/:id",
  requirePermission("hrm_shift_exchange", "view"),
  validateRequest({ params: idParamSchema }),
  HrmController.getShiftExchange,
);
router.patch(
  "/shift-exchanges/:id/decision",
  requirePermission("hrm_shift_exchange", "update"),
  validateRequest({ params: idParamSchema, body: shiftExchangeDecisionBodySchema }),
  HrmController.decideShiftExchange,
);
router.patch(
  "/shift-exchanges/:id/cancel",
  requirePermission("hrm_shift_exchange", "update"),
  validateRequest({ params: idParamSchema, body: cancelShiftExchangeBodySchema }),
  HrmController.cancelShiftExchange,
);

/* Payroll */
router.get(
  "/payroll/policies",
  requirePermission("hrm_payroll", "view"),
  HrmController.listPayrollPolicies,
);
router.post(
  "/payroll/policies",
  requirePermission("hrm_payroll", "create"),
  validateRequest({ body: createPayrollPolicyBodySchema }),
  HrmController.createPayrollPolicy,
);
router.get(
  "/payroll/runs",
  requirePermission("hrm_payroll", "view"),
  validateRequest({ query: listPayrollRunsQuerySchema }),
  HrmController.listPayrollRuns,
);
router.post(
  "/payroll/runs",
  requirePermission("hrm_payroll", "create"),
  validateRequest({ body: createPayrollRunBodySchema }),
  HrmController.createPayrollRun,
);
router.get(
  "/payroll/runs/:id",
  requirePermission("hrm_payroll", "view"),
  validateRequest({ params: idParamSchema }),
  HrmController.getPayrollRun,
);
router.post(
  "/payroll/runs/:id/calculate",
  requirePermission("hrm_payroll", "update"),
  validateRequest({ params: idParamSchema }),
  HrmController.calculatePayrollRun,
);
router.post(
  "/payroll/runs/:id/approve",
  requirePermission("hrm_payroll", "update"),
  validateRequest({ params: idParamSchema }),
  HrmController.approvePayrollRun,
);
router.post(
  "/payroll/runs/:id/cancel",
  requirePermission("hrm_payroll", "update"),
  validateRequest({ params: idParamSchema }),
  HrmController.cancelPayrollRun,
);
router.delete(
  "/payroll/runs/:id",
  // Admin-only: employees must never delete payroll runs, even with module permissions.
  requireRole("admin"),
  validateRequest({ params: idParamSchema }),
  HrmController.deletePayrollRun,
);
router.post(
  "/payroll/runs/:id/adjustments",
  requirePermission("hrm_payroll", "update"),
  validateRequest({ params: idParamSchema, body: createPayrollAdjustmentBodySchema }),
  HrmController.addPayrollAdjustment,
);
router.delete(
  "/payroll/runs/:id/adjustments/:adjustmentId",
  requirePermission("hrm_payroll", "update"),
  validateRequest({ params: adjustmentParamsSchema }),
  HrmController.deletePayrollAdjustment,
);

/* Payouts: Stripe Checkout (gateway-verified) and Cash (employee-confirmed) */
router.get(
  "/payouts/providers",
  requirePermission("hrm_payments", "view"),
  HrmController.listPayoutProviders,
);
router.get(
  "/payouts",
  requirePermission("hrm_payments", "view"),
  validateRequest({ query: listPayoutsQuerySchema }),
  HrmController.listPayouts,
);
router.get(
  "/payouts/:id",
  requirePermission("hrm_payments", "view"),
  validateRequest({ params: idParamSchema }),
  HrmController.getPayout,
);
router.post(
  "/payouts",
  requirePermission("hrm_payments", "create"),
  validateRequest({ body: createPayoutBodySchema }),
  HrmController.createPayout,
);
router.post(
  "/payouts/:id/verify",
  requirePermission("hrm_payments", "update"),
  validateRequest({ params: idParamSchema }),
  HrmController.verifyPayout,
);
router.post(
  "/payouts/:id/cancel",
  requirePermission("hrm_payments", "update"),
  validateRequest({ params: idParamSchema, body: cancelPayoutBodySchema }),
  HrmController.cancelPayout,
);
router.delete(
  "/payouts/:id",
  // Admin-only: employees must never delete payouts, even with module permissions.
  requireRole("admin"),
  validateRequest({ params: idParamSchema }),
  HrmController.deletePayout,
);

/* Personal notifications (any staff account) */
router.get(
  "/notifications",
  staffOnly,
  validateRequest({ query: listNotificationsQuerySchema }),
  HrmController.listNotifications,
);
router.post(
  "/notifications/read-all",
  staffOnly,
  HrmController.markAllNotificationsRead,
);
router.patch(
  "/notifications/:id/read",
  staffOnly,
  validateRequest({ params: idParamSchema }),
  HrmController.markNotificationRead,
);

/* -------------------------- Employee self-service ------------------------- */

const me = Router({ mergeParams: true });
me.use(requireAuth, requireEmployeeSelf);

me.get("/dashboard", HrmSelfController.dashboard);
me.get("/profile", HrmSelfController.profile);
me.get("/schedules", HrmSelfController.listSchedules);
me.get("/attendance", HrmSelfController.listAttendance);
me.post(
  "/attendance/clock-in",
  validateRequest({ body: selfAttendanceActionBodySchema }),
  HrmSelfController.clockIn,
);
me.post(
  "/attendance/clock-out",
  validateRequest({ body: selfAttendanceActionBodySchema }),
  HrmSelfController.clockOut,
);
me.get("/holidays", HrmSelfController.listHolidays);
me.get("/leave-types", HrmSelfController.listLeaveTypes);
me.get("/leave-balances", HrmSelfController.getLeaveBalances);
me.get("/leave-requests", HrmSelfController.listLeaveRequests);
me.post(
  "/leave-requests",
  validateRequest({ body: createSelfLeaveRequestBodySchema }),
  HrmSelfController.createLeaveRequest,
);
me.patch(
  "/leave-requests/:id/cancel",
  validateRequest({ params: idParamSchema, body: cancelLeaveBodySchema }),
  HrmSelfController.cancelLeaveRequest,
);
me.post(
  "/leave-requests/:id/cancel",
  validateRequest({ params: idParamSchema, body: cancelLeaveBodySchema }),
  HrmSelfController.cancelLeaveRequest,
);
me.get("/directory", HrmSelfController.listDirectory);
me.get(
  "/shift-exchanges/calendar",
  validateRequest({ query: shiftExchangeCalendarQuerySchema }),
  HrmSelfController.shiftExchangeCalendar,
);
me.get(
  "/shift-exchanges/colleagues",
  validateRequest({ query: shiftExchangeColleaguesQuerySchema }),
  HrmSelfController.shiftExchangeColleagues,
);
me.get(
  "/shift-exchanges/colleagues/:id",
  validateRequest({ params: idParamSchema, query: shiftExchangeColleaguesQuerySchema }),
  HrmSelfController.shiftExchangeColleagueDetail,
);
me.get("/shift-exchanges", HrmSelfController.listShiftExchanges);
me.post(
  "/shift-exchanges",
  validateRequest({ body: createShiftExchangeBodySchema }),
  HrmSelfController.createShiftExchange,
);
me.patch(
  "/shift-exchanges/:id/cancel",
  validateRequest({ params: idParamSchema, body: cancelShiftExchangeBodySchema }),
  HrmSelfController.cancelShiftExchange,
);
me.post(
  "/shift-exchanges/:id/cancel",
  validateRequest({ params: idParamSchema, body: cancelShiftExchangeBodySchema }),
  HrmSelfController.cancelShiftExchange,
);
me.get("/payslips", HrmSelfController.listPayslips);
me.get(
  "/payslips/:id",
  validateRequest({ params: idParamSchema }),
  HrmSelfController.getPayslip,
);
me.get("/performance", HrmSelfController.performance);
me.get("/activity", HrmSelfController.activity);
me.get("/notifications", HrmSelfController.listNotifications);
me.post("/notifications/read-all", HrmSelfController.markAllNotificationsRead);
me.patch(
  "/notifications/:id/read",
  validateRequest({ params: idParamSchema }),
  HrmSelfController.markNotificationRead,
);

router.use("/me", me);

export default router;
