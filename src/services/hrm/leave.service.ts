import type { PoolClient } from "pg";
import { withTransaction } from "../../config/db";
import {
  HrmWorkforceModel,
  type LeaveRequestRecord,
  type LeaveRequestWithDetails,
  type LeaveTypeRecord,
} from "../../models/hrm/workforce.model";
import { HrmEmployeeModel } from "../../models/hrm/employee.model";
import { HrmPayrollModel } from "../../models/hrm/payroll.model";
import { HrmAuditService } from "./audit.service";
import { HrmNotificationService } from "./notification.service";
import { isUniqueViolation } from "./helpers";
import type {
  CreateAdminLeaveRequestInput,
  CreateSelfLeaveRequestInput,
  CreateLeaveTypeInput as CreateLeaveTypeBodyInput,
  UpdateLeaveTypeInput as UpdateLeaveTypeBodyInput,
} from "../../validators/hrm.validator";

type CreateLeaveTypeInput = CreateLeaveTypeBodyInput;
type UpdateLeaveTypeInput = UpdateLeaveTypeBodyInput;
type AdjustLeaveBalanceInput = {
  employee_id: string;
  leave_type_id: string;
  year: number;
  days: number;
  note: string;
};
type CancelLeaveBodyInputLike = { reason?: string };
import { AppError } from "../../utils/AppError";
import { dhakaLocalToIso, todayDhaka } from "../../utils/hrm-date";
import { listEmployeeWorkingDates } from "./schedule-resolver";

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

function yearOf(date: string): number {
  return Number(date.slice(0, 4));
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Approved leave must be reflected in attendance. Working days in the leave
 * range that have no attendance record yet get an 'absent' row flagged with
 * the leave type so attendance history stays complete while payroll's
 * leave-overrides-absent rule prevents double deduction.
 */
async function syncLeaveAttendance(
  client: PoolClient,
  request: LeaveRequestRecord,
  leaveTypeName: string,
  actor: Actor,
): Promise<number> {
  // Partial-day leave is deducted proportionally in payroll and must not mark
  // the whole day absent in attendance.
  if (request.is_partial_day) return 0;
  const employee = await HrmEmployeeModel.findById(request.employee_id, client);
  if (!employee) return 0;
  const policy = await HrmPayrollModel.findLatestPolicyForPeriod(request.end_date, client);
  const fallbackWeeklyOff = policy?.weekly_off_days ?? [5, 6];
  // Only the employee's assigned working days are skipped by approved leave;
  // weekly offs, holidays and unscheduled days are not counted.
  const workingDates = await listEmployeeWorkingDates(
    employee,
    request.start_date,
    request.end_date,
    fallbackWeeklyOff,
    client,
  );
  let created = 0;

  for (const { date, schedule } of workingDates) {
    const existing = await HrmWorkforceModel.findAttendanceByEmployeeDate(
      request.employee_id,
      date,
      client,
    );
    if (existing) continue;
    await HrmWorkforceModel.insertAttendance(client, {
      employeeId: request.employee_id,
      scheduleId: schedule?.scheduleId ?? null,
      workDate: date,
      clockInAt: schedule?.scheduledStart ?? dhakaLocalToIso(date, "00:00"),
      clockOutAt: null,
      status: "absent",
      lateMinutes: 0,
      earlyLeaveMinutes: 0,
      overtimeMinutes: 0,
      workedMinutes: 0,
      source: "admin",
      note: `Approved leave (${leaveTypeName})`,
      actorUserId: actor.userId,
    });
    created += 1;
  }
  return created;
}

/** Remove attendance rows that were generated solely by an approved leave. */
async function removeLeaveAttendance(
  client: PoolClient,
  request: LeaveRequestRecord,
): Promise<number> {
  const result = await client.query(
    `DELETE FROM attendance_records
     WHERE employee_id = $1
       AND work_date >= $2::date AND work_date <= $3::date
       AND status = 'absent' AND source = 'admin'
       AND note LIKE 'Approved leave (%'`,
    [request.employee_id, request.start_date, request.end_date],
  );
  return result.rowCount ?? 0;
}

async function getLedgerBalance(
  client: PoolClient,
  employeeId: string,
  leaveTypeId: string,
  year: number,
): Promise<number> {
  const { rows } = await client.query<{ balance: string }>(
    `SELECT COALESCE(SUM(days), 0)::text AS balance
     FROM leave_ledger
     WHERE employee_id = $1 AND leave_type_id = $2 AND leave_year = $3`,
    [employeeId, leaveTypeId, year],
  );
  return Number(rows[0]?.balance ?? 0);
}

async function getPendingDays(
  client: PoolClient,
  employeeId: string,
  leaveTypeId: string,
  year: number,
  excludeRequestId?: string,
): Promise<number> {
  const params: unknown[] = [employeeId, leaveTypeId, `${year}-01-01`, `${year}-12-31`];
  let excludeSql = "";
  if (excludeRequestId) {
    params.push(excludeRequestId);
    excludeSql = "AND id <> $5";
  }
  const { rows } = await client.query<{ pending: string }>(
    `SELECT COALESCE(SUM(total_days), 0)::text AS pending
     FROM leave_requests
     WHERE employee_id = $1 AND leave_type_id = $2
       AND status = 'pending'
       AND start_date >= $3::date AND start_date <= $4::date
       ${excludeSql}`,
    params,
  );
  return Number(rows[0]?.pending ?? 0);
}

async function assertLeaveBalance(
  client: PoolClient,
  input: {
    employeeId: string;
    leaveType: LeaveTypeRecord;
    year: number;
    totalDays: number;
    excludeRequestId?: string;
  },
) {
  await HrmWorkforceModel.ensureLeaveAllocations(input.employeeId, input.year, null, client);
  const quota = Number(input.leaveType.annual_quota_days);
  const enforceQuota = input.leaveType.is_paid || quota > 0;
  if (!enforceQuota) return;

  const balance = await getLedgerBalance(client, input.employeeId, input.leaveType.id, input.year);
  const pending = await getPendingDays(
    client,
    input.employeeId,
    input.leaveType.id,
    input.year,
    input.excludeRequestId,
  );
  const available = Math.round((balance - pending) * 100) / 100;
  if (available < input.totalDays) {
    throw new AppError(
      `Insufficient ${input.leaveType.name} balance. Available: ${Math.max(0, available)} day(s), requested: ${input.totalDays} day(s).`,
      400,
      { available_days: Math.max(0, available), requested_days: input.totalDays },
    );
  }
}

export const HrmLeaveService = {
  /* ----------------------------- Leave types ----------------------------- */
  async listLeaveTypes(activeOnly = false): Promise<LeaveTypeRecord[]> {
    return HrmWorkforceModel.listLeaveTypes(activeOnly);
  },

  async createLeaveType(input: CreateLeaveTypeInput, actor: Actor): Promise<LeaveTypeRecord> {
    try {
      return await withTransaction(async (client) => {
        const created = await HrmWorkforceModel.createLeaveType(client, {
          code: input.code,
          name: input.name,
          isPaid: input.is_paid,
          annualQuotaDays: input.annual_quota_days,
          createdBy: actor.userId,
        });
        if (input.is_active === false) {
          const updated = await HrmWorkforceModel.updateLeaveType(client, created.id, {
            isActive: false,
          });
          if (updated) Object.assign(created, updated);
        }
        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "leave_type.created",
            entityType: "leave_type",
            entityId: created.id,
            newValues: created,
          },
          client,
        );
        return created;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppError("A leave type with that code already exists.", 409);
      }
      throw err;
    }
  },

  async updateLeaveType(id: string, input: UpdateLeaveTypeInput, actor: Actor): Promise<LeaveTypeRecord> {
    return withTransaction(async (client) => {
      const existingResult = await client.query<LeaveTypeRecord>(
        "SELECT * FROM leave_types WHERE id = $1 FOR UPDATE",
        [id],
      );
      const existing = existingResult.rows[0];
      if (!existing) throw new AppError("Leave type not found.", 404);
      const updated = await HrmWorkforceModel.updateLeaveType(client, id, {
        name: input.name,
        isPaid: input.is_paid,
        annualQuotaDays: input.annual_quota_days,
        isActive: input.is_active,
      });
      if (!updated) throw new AppError("Leave type not found.", 404);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "leave_type.updated",
          entityType: "leave_type",
          entityId: id,
          oldValues: existing,
          newValues: updated,
        },
        client,
      );
      return updated;
    });
  },

  /* ------------------------------- Balances ------------------------------ */
  async getBalances(employeeId: string, year: number, actorUserId?: string) {
    const employee = await HrmEmployeeModel.findById(employeeId);
    if (!employee) throw new AppError("Employee not found.", 404);
    await HrmWorkforceModel.ensureLeaveAllocations(employeeId, year, actorUserId ?? null);
    const raw = await HrmWorkforceModel.getLeaveBalances(employeeId, year, actorUserId ?? null);
    const pendingResult = await withTransaction(async (client) => {
      const { rows } = await client.query<{ leave_type_id: string; pending: string }>(
        `SELECT leave_type_id, COALESCE(SUM(total_days), 0)::text AS pending
         FROM leave_requests
         WHERE employee_id = $1 AND status = 'pending'
           AND start_date >= $2::date AND start_date <= $3::date
         GROUP BY leave_type_id`,
        [employeeId, `${year}-01-01`, `${year}-12-31`],
      );
      return rows;
    });
    const pendingMap = new Map(pendingResult.map((r) => [r.leave_type_id, Number(r.pending)]));
    return raw.map((row) => {
      const balance = Number(row.balance_days);
      const pending = pendingMap.get(row.leave_type_id) ?? 0;
      return {
        leave_type_id: row.leave_type_id,
        code: row.code,
        name: row.name,
        is_paid: row.is_paid,
        annual_quota_days: Number(row.annual_quota_days),
        balance_days: Math.round(balance * 100) / 100,
        pending_days: Math.round(pending * 100) / 100,
        available_days: Math.round((balance - pending) * 100) / 100,
      };
    });
  },

  async adjustBalance(input: AdjustLeaveBalanceInput, actor: Actor) {
    await withTransaction(async (client) => {
      const employee = await HrmEmployeeModel.findById(input.employee_id, client);
      if (!employee) throw new AppError("Employee not found.", 404);
      const leaveType = await HrmWorkforceModel.findLeaveTypeById(input.leave_type_id, client);
      if (!leaveType) throw new AppError("Leave type not found.", 404);
      await HrmWorkforceModel.ensureLeaveAllocations(input.employee_id, input.year, actor.userId, client);
      const newBalance =
        (await getLedgerBalance(client, input.employee_id, input.leave_type_id, input.year)) +
        input.days;
      if (newBalance < -0.0001) {
        throw new AppError("Adjustment would make the leave balance negative.", 400);
      }
      await HrmWorkforceModel.insertLeaveLedger(client, {
        employeeId: input.employee_id,
        leaveTypeId: input.leave_type_id,
        leaveYear: input.year,
        entryType: "adjustment",
        days: input.days,
        referenceType: "manual_adjustment",
        referenceId: null,
        note: input.note,
        createdBy: actor.userId,
      });
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "leave_balance.adjusted",
          entityType: "leave_ledger",
          entityId: `${input.employee_id}:${input.leave_type_id}:${input.year}`,
          newValues: { days: input.days, balance_after: newBalance, note: input.note },
        },
        client,
      );
    });
    return this.getBalances(input.employee_id, input.year, actor.userId);
  },

  /* ---------------------------- Leave requests --------------------------- */
  async listRequests(filters: {
    employee_id?: string;
    status?: string;
    from?: string;
    to?: string;
    search?: string;
    department?: string;
    page: number;
    limit: number;
  }) {
    return HrmWorkforceModel.listLeaveRequests({
      employeeId: filters.employee_id,
      status: filters.status,
      from: filters.from,
      to: filters.to,
      search: filters.search,
      department: filters.department,
      page: filters.page,
      limit: filters.limit,
    });
  },

  async getRequest(id: string): Promise<LeaveRequestWithDetails> {
    const request = await HrmWorkforceModel.findLeaveRequestById(id);
    if (!request) throw new AppError("Leave request not found.", 404);
    return request;
  },

  async createRequest(input: {
    employeeId: string;
    leaveTypeId: string;
    startDate: string;
    endDate: string;
    isPartialDay?: boolean;
    partialHours?: number | null;
    reason: string;
    attachmentUrl?: string | null;
  }, actor: Actor) {
    if (input.startDate.slice(0, 4) !== input.endDate.slice(0, 4)) {
      throw new AppError("A leave request cannot span across calendar years.", 400);
    }
    const year = yearOf(input.startDate);
    if (input.endDate < input.startDate) {
      throw new AppError("Leave end date must be on or after start date.", 400);
    }
    const isPartialDay = Boolean(input.isPartialDay);
    const partialHours = isPartialDay ? Number(input.partialHours ?? 0) : null;
    if (isPartialDay) {
      if (input.startDate !== input.endDate) {
        throw new AppError("Partial-day leave must be requested for a single date.", 400);
      }
      if (!partialHours || partialHours <= 0 || partialHours > 24) {
        throw new AppError("Partial-day hours must be greater than 0 and at most 24.", 400);
      }
    } else if (input.partialHours !== undefined && input.partialHours !== null) {
      throw new AppError("Partial hours are only allowed for partial-day leave.", 400);
    }
    let totalDays = 0;

    const leaveRequest = await withTransaction(async (client) => {
      const employee = await HrmEmployeeModel.findById(input.employeeId, client);
      if (!employee) throw new AppError("Employee not found.", 404);
      if (employee.status === "terminated") {
        throw new AppError("A terminated employee cannot request leave.", 400);
      }
      const leaveType = await HrmWorkforceModel.findLeaveTypeById(input.leaveTypeId, client);
      if (!leaveType) throw new AppError("Leave type not found.", 404);
      if (!leaveType.is_active) throw new AppError("Selected leave type is inactive.", 400);

      const policy = await HrmPayrollModel.findLatestPolicyForPeriod(input.endDate, client);
      const workingDates = await listEmployeeWorkingDates(
        employee,
        input.startDate,
        input.endDate,
        policy?.weekly_off_days ?? [5, 6],
        client,
      );
      if (isPartialDay) {
        const isScheduledWorkingDay = workingDates.some((d) => d.date === input.startDate);
        if (!isScheduledWorkingDay) {
          throw new AppError(
            "Selected partial-day leave date is not a scheduled working day for this employee.",
            400,
          );
        }
        totalDays = round2((partialHours as number) / 8);
      } else {
        totalDays = workingDates.length;
        if (totalDays <= 0) {
          throw new AppError(
            "Selected leave dates contain no scheduled working days for this employee.",
            400,
          );
        }
      }

      const overlapping = await HrmWorkforceModel.hasOverlappingLeave(
        client,
        input.employeeId,
        input.startDate,
        input.endDate,
      );
      if (overlapping) {
        throw new AppError("An overlapping pending or approved leave request already exists.", 409);
      }

      await assertLeaveBalance(client, {
        employeeId: input.employeeId,
        leaveType,
        year,
        totalDays,
      });

      const created = await HrmWorkforceModel.createLeaveRequest(client, {
        employeeId: input.employeeId,
        leaveTypeId: input.leaveTypeId,
        startDate: input.startDate,
        endDate: input.endDate,
        totalDays,
        isPartialDay,
        partialHours,
        reason: input.reason,
        attachmentUrl: input.attachmentUrl ?? null,
      });
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "leave.requested",
          entityType: "leave_request",
          entityId: created.id,
          newValues: { ...created, leave_type_name: leaveType.name },
        },
        client,
      );
      return {
        record: created,
        leaveTypeName: leaveType.name,
        employeeName: employee.employee_code ?? employee.id,
        employeeUserId: employee.user_id,
      };
    });

    const details = await HrmWorkforceModel.findLeaveRequestById(leaveRequest.record.id);
    await HrmNotificationService.notifyPermissionHolders("hrm_leave", "update", {
      excludeUserId: actor.userId,
      type: "hrm_leave_requested",
      title: "New leave request",
      body: isPartialDay
        ? `${details?.employee_name ?? leaveRequest.employeeName} requested ${partialHours} hour(s) partial-day ${leaveRequest.leaveTypeName} on ${input.startDate}.`
        : `${details?.employee_name ?? leaveRequest.employeeName} requested ${totalDays} day(s) of ${leaveRequest.leaveTypeName} from ${input.startDate} to ${input.endDate}.`,
      email: true,
      emailSubject: `Leave request: ${details?.employee_name ?? "Employee"} (${input.startDate} to ${input.endDate})`,
      emailLines: [
        isPartialDay
          ? `${details?.employee_name ?? "An employee"} requested ${partialHours} hour(s) partial-day ${leaveRequest.leaveTypeName} (${totalDays} day equivalent).`
          : `${details?.employee_name ?? "An employee"} requested ${totalDays} day(s) of ${leaveRequest.leaveTypeName}.`,
        `Dates: ${input.startDate} to ${input.endDate}`,
        `Reason: ${input.reason}`,
      ],
    });
    return details;
  },

  async createSelfRequest(employeeId: string, input: CreateSelfLeaveRequestInput, actor: Actor) {
    return this.createRequest(
      {
        employeeId,
        leaveTypeId: input.leave_type_id,
        startDate: input.start_date,
        endDate: input.end_date,
        isPartialDay: input.is_partial_day,
        partialHours: input.partial_hours ?? null,
        reason: input.reason,
        attachmentUrl: input.attachment_url ?? null,
      },
      actor,
    );
  },

  async createAdminRequest(input: CreateAdminLeaveRequestInput, actor: Actor) {
    return this.createRequest(
      {
        employeeId: input.employee_id,
        leaveTypeId: input.leave_type_id,
        startDate: input.start_date,
        endDate: input.end_date,
        isPartialDay: input.is_partial_day,
        partialHours: input.partial_hours ?? null,
        reason: input.reason,
        attachmentUrl: input.attachment_url ?? null,
      },
      actor,
    );
  },

  async reviewRequest(
    id: string,
    decision: "approve" | "reject",
    note: string | undefined,
    actor: Actor,
  ) {
    let attendanceSynced = 0;
    const outcome = await withTransaction(async (client) => {
      const { rows } = await client.query<LeaveRequestRecord>(
        "SELECT * FROM leave_requests WHERE id = $1 FOR UPDATE",
        [id],
      );
      const request = rows[0];
      if (!request) throw new AppError("Leave request not found.", 404);
      if (request.status !== "pending") {
        throw new AppError("Only pending leave requests can be reviewed.", 409);
      }
      if (request.start_date.slice(0, 4) !== request.end_date.slice(0, 4)) {
        throw new AppError("Cross-year leave requests cannot be approved automatically.", 400);
      }
      const year = yearOf(request.start_date);
      const totalDays = Number(request.total_days);

      if (decision === "approve") {
        const leaveType = await HrmWorkforceModel.findLeaveTypeById(request.leave_type_id, client);
        if (!leaveType) throw new AppError("Leave type not found.", 404);
        await assertLeaveBalance(client, {
          employeeId: request.employee_id,
          leaveType,
          year,
          totalDays,
          excludeRequestId: request.id,
        });
        try {
          await HrmWorkforceModel.insertLeaveLedger(client, {
            employeeId: request.employee_id,
            leaveTypeId: request.leave_type_id,
            leaveYear: year,
            entryType: "usage",
            days: -totalDays,
            referenceType: "leave_request",
            referenceId: request.id,
            note: `Approved leave request (${request.start_date} to ${request.end_date})`,
            createdBy: actor.userId,
          });
        } catch (err) {
          if (isUniqueViolation(err)) {
            throw new AppError("Leave usage has already been recorded for this request.", 409);
          }
          throw err;
        }
        attendanceSynced = await syncLeaveAttendance(client, request, leaveType.name, actor);
      }

      const updated = await HrmWorkforceModel.updateLeaveRequestStatus(client, id, {
        status: decision === "approve" ? "approved" : "rejected",
        reviewedBy: actor.userId,
        decisionNote: note ?? (decision === "approve" ? "Approved" : "Rejected"),
      });
      if (!updated) throw new AppError("Leave request not found.", 404);

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: decision === "approve" ? "leave.approved" : "leave.rejected",
          entityType: "leave_request",
          entityId: id,
          oldValues: request,
          newValues: updated,
          metadata: {
            attendance_days_synced: decision === "approve" ? attendanceSynced : 0,
          },
        },
        client,
      );

      const detailed = await HrmWorkforceModel.findLeaveRequestById(id, client);
      if (!detailed) throw new AppError("Leave request not found.", 404);
      return detailed;
    });

    await HrmNotificationService.notifyUser({
      userId: outcome.employee_user_id,
      type: decision === "approve" ? "hrm_leave_approved" : "hrm_leave_rejected",
      title: decision === "approve" ? "Leave request approved" : "Leave request rejected",
      body:
        decision === "approve"
          ? `Your ${outcome.leave_type_name} request for ${outcome.start_date} to ${outcome.end_date} was approved.`
          : `Your ${outcome.leave_type_name} request for ${outcome.start_date} to ${outcome.end_date} was rejected.${note ? ` Note: ${note}` : ""}`,
      link: "/employee/leave",
      email: true,
      emailSubject:
        decision === "approve" ? "VESTRA leave request approved" : "VESTRA leave request rejected",
      emailLines: [
        `Leave type: ${outcome.leave_type_name}`,
        `Dates: ${outcome.start_date} to ${outcome.end_date}`,
        `Status: ${outcome.status}`,
        ...(note ? [`Reviewer note: ${note}`] : []),
      ],
      emailActionUrl: "/employee/leave",
      emailActionLabel: "View leave",
    });

    return outcome;
  },

  async cancelRequest(
    id: string,
    reason: string | undefined,
    actor: Actor,
    options: { employeeId?: string } = {},
  ) {
    const outcome = await withTransaction(async (client) => {
      const { rows } = await client.query<LeaveRequestRecord>(
        "SELECT * FROM leave_requests WHERE id = $1 FOR UPDATE",
        [id],
      );
      const request = rows[0];
      if (!request) throw new AppError("Leave request not found.", 404);
      if (options.employeeId && request.employee_id !== options.employeeId) {
        throw new AppError("Leave request not found.", 404);
      }
      if (request.status !== "pending" && request.status !== "approved") {
        throw new AppError("Only pending or approved leave requests can be cancelled.", 409);
      }

      if (request.status === "approved") {
        const year = yearOf(request.start_date);
        const totalDays = Number(request.total_days);
        try {
          await HrmWorkforceModel.insertLeaveLedger(client, {
            employeeId: request.employee_id,
            leaveTypeId: request.leave_type_id,
            leaveYear: year,
            entryType: "cancellation",
            days: totalDays,
            referenceType: "leave_request",
            referenceId: request.id,
            note: `Cancelled approved leave request${reason ? `: ${reason}` : ""}`,
            createdBy: actor.userId,
          });
        } catch (err) {
          if (isUniqueViolation(err)) {
            throw new AppError("This leave request has already been cancelled.", 409);
          }
          throw err;
        }
        await removeLeaveAttendance(client, request);
      }

      const updated = await HrmWorkforceModel.updateLeaveRequestStatus(client, id, {
        status: "cancelled",
        reviewedBy: options.employeeId ? undefined : actor.userId,
        decisionNote: reason ?? "Cancelled",
      });
      if (!updated) throw new AppError("Leave request not found.", 404);

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: options.employeeId ? "leave.cancelled_by_employee" : "leave.cancelled",
          entityType: "leave_request",
          entityId: id,
          oldValues: request,
          newValues: updated,
          metadata: { reason: reason ?? null },
        },
        client,
      );

      const detailed = await HrmWorkforceModel.findLeaveRequestById(id, client);
      if (!detailed) throw new AppError("Leave request not found.", 404);
      return detailed;
    });

    if (options.employeeId) {
      await HrmNotificationService.notifyPermissionHolders("hrm_leave", "update", {
        excludeUserId: actor.userId,
        type: "hrm_leave_cancelled",
        title: "Leave request cancelled",
        body: `${outcome.employee_name} cancelled their ${outcome.leave_type_name} request for ${outcome.start_date} to ${outcome.end_date}.`,
      });
    } else {
      await HrmNotificationService.notifyUser({
        userId: outcome.employee_user_id,
        type: "hrm_leave_cancelled",
        title: "Leave request cancelled",
        body: `Your ${outcome.leave_type_name} request for ${outcome.start_date} to ${outcome.end_date} was cancelled by HR.${reason ? ` Reason: ${reason}` : ""}`,
        link: "/employee/leave",
        email: true,
        emailSubject: "VESTRA leave request cancelled",
      });
    }

    return outcome;
  },
};
