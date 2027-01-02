import type { PoolClient } from "pg";
import { query, withTransaction } from "../../config/db";
import {
  HrmWorkforceModel,
  type ScheduleStatus,
  type ShiftExchangeRecord,
  type ShiftExchangeWithDetails,
} from "../../models/hrm/workforce.model";
import { HrmEmployeeModel } from "../../models/hrm/employee.model";
import type { CreateShiftExchangeInput } from "../../validators/hrm.validator";
import type { HrmEmployeeRecord } from "../../types";
import { AppError } from "../../utils/AppError";
import { todayDhaka } from "../../utils/hrm-date";
import { HrmAuditService } from "./audit.service";
import { frontendUrl, hashToken, makeSecureToken } from "./helpers";
import { HrmNotificationService } from "./notification.service";
import {
  formatEmploymentTypeLabel,
  getExpectedScheduleFromCalendarDay,
  isActiveScheduleStatus,
  isEmployeeEligibleOnDate,
  resolveScheduleCalendar,
  scheduleWindowsOverlap,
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

interface Recipient {
  userId: string;
  email: string;
  fullName: string;
}

interface TokenView {
  request_id: string;
  recipient_type: "target" | "approver";
  recipient_user_id: string;
  recipient_email: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  request_status: string;
}

export interface ShiftExchangeScheduleView {
  work_date: string;
  shift_id: string | null;
  shift_name: string;
  employment_type: string;
  employment_type_label: string;
  scheduled_start: string;
  scheduled_end: string;
  break_minutes: number;
  crosses_midnight: boolean;
  source: ResolvedSchedule["source"];
  schedule_id: string | null;
  status: ScheduleStatus;
}

export type ShiftExchangeCalendarReason =
  | "past"
  | "today"
  | "weekly_off"
  | "holiday"
  | "leave"
  | "existing_exchange"
  | "no_schedule";

function serializeSchedule(schedule: ResolvedSchedule): ShiftExchangeScheduleView {
  return {
    work_date: schedule.workDate,
    shift_id: schedule.shiftId,
    shift_name: schedule.shiftName,
    employment_type: schedule.employmentType,
    employment_type_label: formatEmploymentTypeLabel(schedule.employmentType),
    scheduled_start: schedule.scheduledStart,
    scheduled_end: schedule.scheduledEnd,
    break_minutes: schedule.breakMinutes,
    crosses_midnight: schedule.crossesMidnight,
    source: schedule.source,
    schedule_id: schedule.scheduleId,
    status: schedule.status,
  };
}

function dateKey(value: unknown): string {
  return String(value ?? "").slice(0, 10);
}

function assertTokenUsable(token: {
  used_at: string | null;
  revoked_at: string | null;
  expires_at: string;
}): "ok" | "revoked" | "used" | "expired" {
  if (token.revoked_at) return "revoked";
  if (token.used_at) return "used";
  if (new Date(token.expires_at).getTime() <= Date.now()) return "expired";
  return "ok";
}

function assertFutureExchangeDate(workDate: string): void {
  const today = todayDhaka();
  if (workDate <= today) {
    throw new AppError(
      "Shift exchanges must be requested at least one calendar day in advance.",
      400,
    );
  }
}

/**
 * Resolve the requester's dynamically expected shift for a future date. Never
 * creates schedule rows.
 */
async function resolveRequesterExchangeSchedule(
  employee: HrmEmployeeRecord,
  workDate: string,
  client?: PoolClient,
): Promise<ResolvedSchedule> {
  if (!isEmployeeEligibleOnDate(employee, workDate)) {
    throw new AppError("You are not employed on the selected date.", 400);
  }
  const calendar = await resolveScheduleCalendar(employee, workDate, workDate, client);
  const day = calendar.byDate.get(workDate) ?? null;
  if (day?.isHoliday) {
    throw new AppError("The selected date is a company holiday.", 400);
  }
  if (day?.fullDayLeave) {
    throw new AppError("The selected date falls within your approved leave.", 400);
  }
  const schedule = getExpectedScheduleFromCalendarDay(day);
  if (!schedule || !isActiveScheduleStatus(schedule.status)) {
    throw new AppError("You do not have a scheduled working shift on the selected date.", 400);
  }
  return schedule;
}

/**
 * Resolve the approver for an accepted shift exchange. There is no Manager role
 * in the system: an active employee granted `hrm_shift_exchange` update access
 * is preferred, otherwise the first active administrator receives the approval
 * token. Requester and target are always excluded.
 */
async function loadApproverRecipient(
  client: PoolClient,
  requesterEmployeeId: string,
  targetEmployeeId: string,
): Promise<Recipient | null> {
  const { rows: delegates } = await client.query<Recipient>(
    `SELECT u.id AS "userId", u.email, u.full_name AS "fullName"
     FROM employees e
     JOIN users u ON u.id = e.user_id
     JOIN employee_permissions ep ON ep.user_id = u.id
     WHERE e.id <> ALL($1::uuid[])
       AND e.status <> 'terminated'
       AND u.is_active = TRUE
       AND ep.module_key = 'hrm_shift_exchange'
       AND ep.can_update = TRUE
     ORDER BY u.created_at ASC
     LIMIT 1`,
    [[requesterEmployeeId, targetEmployeeId]],
  );
  if (delegates[0]) return delegates[0];

  const { rows: admins } = await client.query<Recipient>(
    `SELECT id AS "userId", email, full_name AS "fullName"
     FROM users
     WHERE role = 'admin' AND is_active = TRUE
     ORDER BY created_at ASC
     LIMIT 1`,
  );
  return admins[0] ?? null;
}

async function issueToken(
  client: PoolClient,
  input: {
    requestId: string;
    recipientType: "target" | "approver";
    recipient: Recipient;
  },
): Promise<string> {
  const { token, hash, expiresAt } = makeSecureToken();
  await HrmWorkforceModel.insertShiftToken(client, {
    requestId: input.requestId,
    recipientType: input.recipientType,
    recipientUserId: input.recipient.userId,
    recipientEmail: input.recipient.email,
    tokenHash: hash,
    expiresAt,
  });
  return token;
}

async function sendTargetInvite(
  req: ShiftExchangeWithDetails,
  recipient: Recipient,
  token: string,
  actor: Actor,
) {
  const link = `/shift-exchange/respond?token=${encodeURIComponent(token)}`;
  await HrmNotificationService.notifyUser({
    userId: recipient.userId,
    type: "hrm_shift_exchange_requested",
    title: "Shift exchange request",
    body: `${req.requester_name} wants to exchange their shift on ${req.work_date} (${req.requester_shift_name}) with your shift (${req.target_shift_name}).`,
    link,
    email: true,
    emailSubject: `VESTRA shift exchange request from ${req.requester_name}`,
    emailLines: [
      `${req.requester_name} requested a same-day shift exchange with you on ${req.work_date}.`,
      `Their shift: ${req.requester_shift_name} (${req.requester_scheduled_start} – ${req.requester_scheduled_end})`,
      `Your shift: ${req.target_shift_name} (${req.target_scheduled_start} – ${req.target_scheduled_end})`,
      ...(req.requester_note ? [`Note: ${req.requester_note}`] : []),
      "This secure link expires after a single response. Sign in with your own account to respond.",
    ],
    emailActionUrl: frontendUrl(link),
    emailActionLabel: "Review shift exchange",
  });
  await HrmNotificationService.notifyUser({
    userId: req.requester_user_id,
    type: "hrm_shift_exchange_sent",
    title: "Shift exchange requested",
    body: `Your exchange request to ${req.target_name} for ${req.work_date} was sent.`,
    link: "/employee/schedule",
  });
  void actor;
}

async function sendApproverInvite(
  req: ShiftExchangeWithDetails,
  recipient: Recipient,
  token: string,
) {
  const link = `/shift-exchange/respond?token=${encodeURIComponent(token)}`;
  await HrmNotificationService.notifyUser({
    userId: recipient.userId,
    type: "hrm_shift_exchange_pending_approval",
    title: "Shift exchange awaiting approval",
    body: `${req.requester_name} and ${req.target_name} accepted a shift exchange for ${req.work_date}. Approve or reject it from your secure link.`,
    link,
    email: true,
    emailSubject: `VESTRA shift exchange awaiting approval — ${req.requester_name} / ${req.target_name}`,
    emailLines: [
      `${req.target_name} accepted ${req.requester_name}'s shift exchange request for ${req.work_date}.`,
      `${req.requester_name}: ${req.requester_shift_name} (${req.requester_scheduled_start} – ${req.requester_scheduled_end})`,
      `${req.target_name}: ${req.target_shift_name} (${req.target_scheduled_start} – ${req.target_scheduled_end})`,
      ...(req.target_note ? [`Target note: ${req.target_note}`] : []),
      "This secure link expires after a single decision. Sign in with your own account to approve or reject.",
    ],
    emailActionUrl: frontendUrl(link),
    emailActionLabel: "Review and decide",
  });
}

async function mapAndSendPostDecisionNotifications(
  req: ShiftExchangeWithDetails,
  decision: "approved" | "rejected" | "cancelled",
  by: "approver" | "target" | "requester" | "admin",
) {
  const title =
    decision === "approved"
      ? "Shift exchange approved"
      : decision === "rejected"
        ? "Shift exchange rejected"
        : "Shift exchange cancelled";
  const body =
    decision === "approved"
      ? `The shift exchange between ${req.requester_name} and ${req.target_name} for ${req.work_date} was approved. The exchanged assignments are now confirmed for that date.`
      : decision === "rejected"
        ? `The shift exchange between ${req.requester_name} and ${req.target_name} for ${req.work_date} was rejected.`
        : `The shift exchange between ${req.requester_name} and ${req.target_name} for ${req.work_date} was cancelled.`;
  const recipients: Array<{ userId: string; name: string }> = [
    { userId: req.requester_user_id, name: req.requester_name },
    { userId: req.target_user_id, name: req.target_name },
  ];
  for (const recipient of recipients) {
    await HrmNotificationService.notifyUser({
      userId: recipient.userId,
      type: `hrm_shift_exchange_${decision}`,
      title,
      body,
      link: "/employee/schedule",
      email: true,
      emailSubject: `VESTRA ${title.toLowerCase()}`,
      emailLines: [
        body,
        `Date: ${req.work_date}`,
        `Requester: ${req.requester_name} — ${req.requester_shift_name} (${req.requester_scheduled_start} – ${req.requester_scheduled_end})`,
        `Target: ${req.target_name} — ${req.target_shift_name} (${req.target_scheduled_start} – ${req.target_scheduled_end})`,
        ...(req.approver_note ? [`Decision note: ${req.approver_note}`] : []),
      ],
      emailActionUrl: frontendUrl("/employee/schedule"),
      emailActionLabel: "Open shift exchange",
    });
  }
  void by;
}

/**
 * Apply a confirmed shift exchange as active assignments:
 *  - revalidate the date is still in the future and no other pending/confirmed
 *    exchange claims either employee on that date;
 *  - mark legacy non-exchange `assigned` rows for both employees as `swapped`;
 *  - insert exactly two exchange-linked `assigned` schedule rows on the
 *    exchanged date using each counterparty's snapshotted shift timings.
 * Runs inside the approval transaction; throws AppError on conflict so the
 * whole transaction rolls back cleanly.
 */
async function approveExchangeRequest(
  client: PoolClient,
  request: ShiftExchangeRecord,
  actorUserId: string,
): Promise<{
  requesterScheduleId: string;
  targetScheduleId: string;
}> {
  if (!request.work_date) {
    throw new AppError("This shift exchange request does not have an exchange date.", 409);
  }
  const workDate = dateKey(request.work_date);
  if (workDate <= todayDhaka()) {
    throw new AppError(
      "This shift exchange date is no longer in the future and cannot be approved.",
      409,
    );
  }
  const requesterStart = request.requester_scheduled_start;
  const requesterEnd = request.requester_scheduled_end;
  const targetStart = request.target_scheduled_start;
  const targetEnd = request.target_scheduled_end;
  if (!requesterStart || !requesterEnd || !targetStart || !targetEnd) {
    throw new AppError("This shift exchange request is missing shift timing details.", 409);
  }

  const conflict = await HrmWorkforceModel.hasExchangeConflictForDate(
    workDate,
    [request.requester_employee_id, request.target_employee_id],
    request.id,
    client,
  );
  if (conflict) {
    throw new AppError(
      "Another shift exchange or confirmed assignment already exists for one of these employees on this date.",
      409,
    );
  }

  const swappedLegacyRows = await HrmWorkforceModel.markLegacyAssignedSwappedForDate(
    client,
    [request.requester_employee_id, request.target_employee_id],
    workDate,
  );
  for (const row of swappedLegacyRows) {
    await HrmWorkforceModel.unlinkAttendanceFromSchedule(client, row.id);
  }

  const requesterRow = await HrmWorkforceModel.insertSchedule(client, {
    employeeId: request.requester_employee_id,
    shiftId: request.target_shift_id,
    workDate,
    scheduledStart: targetStart,
    scheduledEnd: targetEnd,
    status: "assigned",
    createdBy: actorUserId,
    shiftExchangeRequestId: request.id,
    breakMinutes: request.target_break_minutes ?? 0,
    crossesMidnight: Boolean(request.target_crosses_midnight),
  });
  if (!requesterRow) {
    throw new AppError("A schedule already exists for the requester on this date.", 409);
  }

  const targetRow = await HrmWorkforceModel.insertSchedule(client, {
    employeeId: request.target_employee_id,
    shiftId: request.requester_shift_id,
    workDate,
    scheduledStart: requesterStart,
    scheduledEnd: requesterEnd,
    status: "assigned",
    createdBy: actorUserId,
    shiftExchangeRequestId: request.id,
    breakMinutes: request.requester_break_minutes ?? 0,
    crossesMidnight: Boolean(request.requester_crosses_midnight),
  });
  if (!targetRow) {
    throw new AppError("A schedule already exists for the selected colleague on this date.", 409);
  }

  return {
    requesterScheduleId: requesterRow.id,
    targetScheduleId: targetRow.id,
  };
}

export const HrmShiftExchangeService = {
  /* --------------------------- Availability --------------------------- */

  async calendar(employee: HrmEmployeeRecord, from: string, to: string) {
    const today = todayDhaka();
    const calendar = await resolveScheduleCalendar(employee, from, to);
    const busyRows = await HrmWorkforceModel.listExchangeBusyDates(employee.id, from, to);
    const busyDates = new Set(busyRows.map((row) => dateKey(row.work_date)));

    const days = calendar.days.map((day) => {
      const expected = getExpectedScheduleFromCalendarDay(day);
      let reason: ShiftExchangeCalendarReason | null = null;
      if (day.date < today) reason = "past";
      else if (day.date === today) reason = "today";
      else if (busyDates.has(day.date)) reason = "existing_exchange";
      else if (!isEmployeeEligibleOnDate(employee, day.date)) reason = "no_schedule";
      else if (day.isHoliday) reason = "holiday";
      else if (day.fullDayLeave) reason = "leave";
      else if (!expected) reason = day.patternWeeklyOff ? "weekly_off" : "no_schedule";
      else if (!isActiveScheduleStatus(expected.status)) reason = "no_schedule";

      return {
        date: day.date,
        selectable: reason === null,
        reason,
        schedule: expected ? serializeSchedule(expected) : null,
      };
    });

    return {
      today,
      from,
      to,
      work_config: {
        employment_type: calendar.config.employmentType,
        employment_type_label: formatEmploymentTypeLabel(calendar.config.employmentType),
        working_days: calendar.config.workingDays,
        effective_shift: calendar.config.shift,
      },
      days,
    };
  },

  async availableColleagues(employee: HrmEmployeeRecord, workDate: string) {
    assertFutureExchangeDate(workDate);
    const requesterSchedule = await resolveRequesterExchangeSchedule(employee, workDate);
    const busyIds = new Set(
      await HrmWorkforceModel.listEmployeeIdsBusyOnExchangeDate(workDate),
    );
    if (busyIds.has(employee.id)) {
      throw new AppError(
        "You already have a pending or confirmed shift exchange on this date.",
        409,
      );
    }

    const employees = await HrmEmployeeModel.listActiveForShiftExchange();
    const colleagues: Array<{
      employee_id: string;
      full_name: string;
      employee_code: string | null;
      department: string | null;
      designation: string | null;
      schedule: ShiftExchangeScheduleView;
    }> = [];

    for (const candidate of employees) {
      if (candidate.id === employee.id) continue;
      if (busyIds.has(candidate.id)) continue;
      if (!isEmployeeEligibleOnDate(candidate, workDate)) continue;
      const candidateCalendar = await resolveScheduleCalendar(
        candidate,
        workDate,
        workDate,
      );
      const candidateDay = candidateCalendar.byDate.get(workDate) ?? null;
      const candidateSchedule = getExpectedScheduleFromCalendarDay(candidateDay);
      if (!candidateSchedule || !isActiveScheduleStatus(candidateSchedule.status)) continue;
      if (!scheduleWindowsOverlap(requesterSchedule, candidateSchedule)) continue;
      colleagues.push({
        employee_id: candidate.id,
        full_name: candidate.full_name,
        employee_code: candidate.employee_code,
        department: candidate.department,
        designation: candidate.designation,
        schedule: serializeSchedule(candidateSchedule),
      });
    }

    return {
      work_date: workDate,
      requester_schedule: serializeSchedule(requesterSchedule),
      colleagues,
    };
  },

  async colleagueDetail(employee: HrmEmployeeRecord, workDate: string, colleagueId: string) {
    assertFutureExchangeDate(workDate);
    if (colleagueId === employee.id) {
      throw new AppError("Select another employee to exchange shifts with.", 400);
    }
    const requesterSchedule = await resolveRequesterExchangeSchedule(employee, workDate);
    const busyIds = new Set(
      await HrmWorkforceModel.listEmployeeIdsBusyOnExchangeDate(workDate),
    );
    if (busyIds.has(employee.id)) {
      throw new AppError(
        "You already have a pending or confirmed shift exchange on this date.",
        409,
      );
    }

    const target = await HrmEmployeeModel.findById(colleagueId);
    if (!target || target.status === "terminated") {
      throw new AppError("Employee not found.", 404);
    }
    if (busyIds.has(colleagueId)) {
      throw new AppError(
        "This colleague already has a pending or confirmed shift exchange on this date.",
        409,
      );
    }
    if (!isEmployeeEligibleOnDate(target, workDate)) {
      throw new AppError("This colleague is not employed on this date.", 409);
    }
    const targetCalendar = await resolveScheduleCalendar(target, workDate, workDate);
    const targetDay = targetCalendar.byDate.get(workDate) ?? null;
    const targetSchedule = getExpectedScheduleFromCalendarDay(targetDay);
    if (!targetSchedule) {
      if (targetDay?.isHoliday) {
        throw new AppError("This colleague is not working on this date (holiday).", 409);
      }
      if (targetDay?.fullDayLeave) {
        throw new AppError("This colleague is on approved leave on this date.", 409);
      }
      if (targetDay?.patternWeeklyOff) {
        throw new AppError("This colleague is off on this date.", 409);
      }
      throw new AppError("This colleague does not have a scheduled working shift on this date.", 409);
    }
    if (!scheduleWindowsOverlap(requesterSchedule, targetSchedule)) {
      throw new AppError(
        "This colleague's shift does not overlap with your shift on this date.",
        409,
      );
    }

    const nameRes = await query<{ full_name: string }>(
      "SELECT full_name FROM users WHERE id = $1 LIMIT 1",
      [target.user_id],
    );
    return {
      work_date: workDate,
      requester_schedule: serializeSchedule(requesterSchedule),
      employee: {
        id: target.id,
        full_name: nameRes.rows[0]?.full_name ?? "",
        employee_code: target.employee_code,
        department: target.department,
        designation: target.designation,
      },
      schedule: serializeSchedule(targetSchedule),
    };
  },

  /* ----------------------------- Requests ----------------------------- */

  async create(employee: HrmEmployeeRecord, input: CreateShiftExchangeInput, actor: Actor) {
    const created = await withTransaction(async (client) => {
      const workDate = dateKey(input.work_date);
      assertFutureExchangeDate(workDate);
      if (input.target_employee_id === employee.id) {
        throw new AppError("You cannot request a shift exchange with yourself.", 400);
      }

      // Serialise exchange creations per calendar date so concurrent requests
      // cannot both claim the same employee/date.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `shift_exchange:${workDate}`,
      ]);

      const requester = await HrmEmployeeModel.findById(employee.id, client);
      if (!requester) throw new AppError("Employee profile not found.", 404);
      if (requester.status === "terminated") {
        throw new AppError("Terminated employees cannot request a shift exchange.", 400);
      }

      const busyIds = await HrmWorkforceModel.listEmployeeIdsBusyOnExchangeDate(
        workDate,
        client,
      );
      if (busyIds.includes(requester.id)) {
        throw new AppError(
          "You already have a pending or confirmed shift exchange on this date.",
          409,
        );
      }

      const requesterSchedule = await resolveRequesterExchangeSchedule(
        requester,
        workDate,
        client,
      );

      const targetResult = await client.query<
        HrmEmployeeRecord & { full_name: string; email: string }
      >(
        `SELECT e.*, u.full_name, u.email
         FROM employees e JOIN users u ON u.id = e.user_id
         WHERE e.id = $1 LIMIT 1`,
        [input.target_employee_id],
      );
      const targetEmployee = targetResult.rows[0];
      if (!targetEmployee) throw new AppError("Target employee not found.", 404);
      if (targetEmployee.status === "terminated") {
        throw new AppError("Cannot exchange shifts with a terminated employee.", 400);
      }
      if (!targetEmployee.email) {
        throw new AppError("Target employee has no email address.", 400);
      }
      if (!isEmployeeEligibleOnDate(targetEmployee, workDate)) {
        throw new AppError("The selected colleague is not employed on this date.", 409);
      }
      if (busyIds.includes(targetEmployee.id)) {
        throw new AppError(
          "The selected colleague already has a pending or confirmed shift exchange on this date.",
          409,
        );
      }

      const targetCalendar = await resolveScheduleCalendar(
        targetEmployee,
        workDate,
        workDate,
        client,
      );
      const targetDay = targetCalendar.byDate.get(workDate) ?? null;
      const targetSchedule = getExpectedScheduleFromCalendarDay(targetDay);
      if (!targetSchedule || !isActiveScheduleStatus(targetSchedule.status)) {
        if (targetDay?.isHoliday) {
          throw new AppError("The selected colleague is not working on this date (holiday).", 409);
        }
        if (targetDay?.fullDayLeave) {
          throw new AppError("The selected colleague is on approved leave on this date.", 409);
        }
        if (targetDay?.patternWeeklyOff) {
          throw new AppError("The selected colleague is off on this date.", 409);
        }
        throw new AppError(
          "The selected colleague does not have a scheduled working shift on this date.",
          409,
        );
      }
      if (!scheduleWindowsOverlap(requesterSchedule, targetSchedule)) {
        throw new AppError(
          "Your shift and the selected colleague's shift must overlap in time on this date.",
          409,
        );
      }

      const request = await HrmWorkforceModel.createShiftExchange(client, {
        requesterEmployeeId: requester.id,
        requesterScheduleId: requesterSchedule.scheduleId ?? null,
        targetEmployeeId: targetEmployee.id,
        targetScheduleId: targetSchedule.scheduleId ?? null,
        workDate,
        requesterShiftId: requesterSchedule.shiftId,
        targetShiftId: targetSchedule.shiftId,
        requesterShiftName: requesterSchedule.shiftName,
        targetShiftName: targetSchedule.shiftName,
        requesterEmploymentType: requesterSchedule.employmentType,
        targetEmploymentType: targetSchedule.employmentType,
        requesterScheduledStart: requesterSchedule.scheduledStart,
        requesterScheduledEnd: requesterSchedule.scheduledEnd,
        targetScheduledStart: targetSchedule.scheduledStart,
        targetScheduledEnd: targetSchedule.scheduledEnd,
        requesterBreakMinutes: requesterSchedule.breakMinutes,
        targetBreakMinutes: targetSchedule.breakMinutes,
        requesterCrossesMidnight: requesterSchedule.crossesMidnight,
        targetCrossesMidnight: targetSchedule.crossesMidnight,
        requesterNote: input.requester_note ?? null,
      });

      const details = await HrmWorkforceModel.findShiftExchangeById(request.id, client);
      if (!details) throw new AppError("Shift exchange request could not be loaded.", 500);

      const recipient: Recipient = {
        userId: targetEmployee.user_id,
        email: targetEmployee.email,
        fullName: targetEmployee.full_name,
      };
      const token = await issueToken(client, {
        requestId: request.id,
        recipientType: "target",
        recipient,
      });

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "shift_exchange.requested",
          entityType: "shift_exchange",
          entityId: request.id,
          newValues: {
            status: request.status,
            work_date: workDate,
            target_employee_id: request.target_employee_id,
            requester_shift_name: requesterSchedule.shiftName,
            target_shift_name: targetSchedule.shiftName,
          },
        },
        client,
      );

      return { request: details, token, recipient };
    });

    await sendTargetInvite(created.request, created.recipient, created.token, actor);
    return created.request;
  },

  async list(filters: {
    employee_id?: string;
    status?: string;
    page: number;
    limit: number;
  }) {
    return HrmWorkforceModel.listShiftExchanges({
      employeeId: filters.employee_id,
      status: filters.status,
      page: filters.page,
      limit: filters.limit,
    });
  },

  async getDetail(id: string): Promise<ShiftExchangeWithDetails> {
    const request = await HrmWorkforceModel.findShiftExchangeById(id);
    if (!request) throw new AppError("Shift exchange request not found.", 404);
    return request;
  },

  async listMine(employeeId: string, filters: { status?: string; page: number; limit: number }) {
    return HrmWorkforceModel.listShiftExchanges({
      employeeId,
      status: filters.status,
      page: filters.page,
      limit: filters.limit,
    });
  },

  async cancel(
    id: string,
    reason: string | undefined,
    options: { employeeId?: string },
    actor: Actor,
  ) {
    const details = await withTransaction(async (client) => {
      const existing = await HrmWorkforceModel.findShiftExchangeForUpdate(client, id);
      if (!existing) throw new AppError("Shift exchange request not found.", 404);
      if (options.employeeId && existing.requester_employee_id !== options.employeeId) {
        throw new AppError("You can only cancel your own shift exchange requests.", 403);
      }
      if (existing.status !== "pending_target" && existing.status !== "pending_approval") {
        throw new AppError("Only pending shift exchange requests can be cancelled.", 409);
      }
      const updated = await HrmWorkforceModel.updateShiftExchange(client, id, {
        status: "cancelled",
        approverNote: reason ? `Cancelled: ${reason}` : null,
      });
      if (!updated) throw new AppError("Shift exchange request could not be cancelled.", 409);
      await HrmWorkforceModel.revokeShiftTokens(client, id);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "shift_exchange.cancelled",
          entityType: "shift_exchange",
          entityId: id,
          oldValues: { status: existing.status },
          newValues: { status: "cancelled" },
          metadata: { reason: reason ?? null, cancelled_by: options.employeeId ? "employee" : "staff" },
        },
        client,
      );
      const detailed = await HrmWorkforceModel.findShiftExchangeById(id, client);
      if (!detailed) throw new AppError("Shift exchange request not found.", 404);
      return detailed;
    });

    await mapAndSendPostDecisionNotifications(
      details,
      "cancelled",
      options.employeeId ? "requester" : "admin",
    );
    return details;
  },

  /**
   * Validate an email token for the currently authenticated user and return a
   * safe preview (never returns the token hash).
   */
  async previewByToken(token: string, userId: string) {
    const tokenRow = await HrmWorkforceModel.findShiftTokenByHash(hashToken(token));
    if (!tokenRow) throw new AppError("This shift exchange link is invalid.", 404);
    if (tokenRow.recipient_user_id !== userId) {
      throw new AppError("This shift exchange link belongs to a different account.", 403);
    }
    const status = assertTokenUsable(tokenRow);
    if (status === "revoked") throw new AppError("This shift exchange link has been revoked.", 410);
    if (status === "used") throw new AppError("This shift exchange link has already been used.", 410);
    if (status === "expired") throw new AppError("This shift exchange link has expired.", 410);

    const expectedStatus =
      tokenRow.recipient_type === "target" ? "pending_target" : "pending_approval";
    if (tokenRow.request_status !== expectedStatus) {
      throw new AppError("This shift exchange request is no longer awaiting your response.", 409);
    }

    const request = await HrmWorkforceModel.findShiftExchangeById(tokenRow.request_id);
    if (!request) throw new AppError("Shift exchange request not found.", 404);
    return {
      request,
      token_context: {
        recipient_type: tokenRow.recipient_type,
        expires_at: tokenRow.expires_at,
        request_status: tokenRow.request_status,
      },
    };
  },

  async respondByToken(
    token: string,
    action: "accept" | "reject" | "approve",
    note: string | undefined,
    actor: Actor,
  ) {
    const hash = hashToken(token);
    type Outcome =
      | { kind: "error"; status: number; message: string }
      | {
          kind: "target_accept";
          request: ShiftExchangeWithDetails;
          approver: Recipient;
          nextToken: string;
        }
      | {
          kind: "final";
          request: ShiftExchangeWithDetails;
          decision: "approved" | "rejected" | "expired";
          by: "target" | "approver";
        };

    const outcome = await withTransaction(async (client): Promise<Outcome> => {
      const tokenRow = await HrmWorkforceModel.findShiftTokenForUpdate(client, hash);
      if (!tokenRow) {
        return { kind: "error", status: 404, message: "This shift exchange link is invalid." };
      }
      if (tokenRow.recipient_user_id !== actor.userId) {
        return {
          kind: "error",
          status: 403,
          message: "This shift exchange link belongs to a different account.",
        };
      }
      const usability = assertTokenUsable(tokenRow);
      if (usability === "revoked") {
        return { kind: "error", status: 410, message: "This shift exchange link has been revoked." };
      }
      if (usability === "used") {
        return { kind: "error", status: 410, message: "This shift exchange link has already been used." };
      }

      const request = await HrmWorkforceModel.findShiftExchangeForUpdate(
        client,
        tokenRow.request_id,
      );
      if (!request) {
        return { kind: "error", status: 404, message: "Shift exchange request not found." };
      }

      if (usability === "expired") {
        if (request.status === "pending_target" || request.status === "pending_approval") {
          await HrmWorkforceModel.updateShiftExchange(client, request.id, { status: "expired" });
          await HrmWorkforceModel.revokeShiftTokens(client, request.id);
          await HrmAuditService.record(
            {
              ...actorAudit(actor),
              action: "shift_exchange.expired",
              entityType: "shift_exchange",
              entityId: request.id,
              oldValues: { status: request.status },
              newValues: { status: "expired" },
            },
            client,
          );
        }
        return {
          kind: "final",
          request: (await HrmWorkforceModel.findShiftExchangeById(request.id, client))!,
          decision: "expired",
          by: tokenRow.recipient_type,
        };
      }

      const expectedStatus =
        tokenRow.recipient_type === "target" ? "pending_target" : "pending_approval";
      if (request.status !== expectedStatus) {
        return {
          kind: "error",
          status: 409,
          message: "This shift exchange request is no longer awaiting your response.",
        };
      }

      if (tokenRow.recipient_type === "target") {
        if (action === "approve") {
          return {
            kind: "error",
            status: 400,
            message: "The target employee can only accept or reject the exchange.",
          };
        }
        if (action === "reject") {
          const updated = await HrmWorkforceModel.updateShiftExchange(client, request.id, {
            status: "rejected",
            targetNote: note ?? null,
            targetRespondedAt: true,
          });
          await HrmWorkforceModel.markShiftTokenUsed(client, tokenRow.id);
          await HrmWorkforceModel.revokeShiftTokens(client, request.id);
          await HrmAuditService.record(
            {
              ...actorAudit(actor),
              action: "shift_exchange.rejected_by_target",
              entityType: "shift_exchange",
              entityId: request.id,
              oldValues: { status: request.status },
              newValues: { status: updated?.status ?? "rejected" },
            },
            client,
          );
          const detailed = await HrmWorkforceModel.findShiftExchangeById(request.id, client);
          return {
            kind: "final",
            request: detailed!,
            decision: "rejected",
            by: "target",
          };
        }

        if (request.work_date && dateKey(request.work_date) <= todayDhaka()) {
          return {
            kind: "error",
            status: 409,
            message: "This shift exchange date is no longer in the future.",
          };
        }

        const approver = await loadApproverRecipient(
          client,
          request.requester_employee_id,
          request.target_employee_id,
        );
        if (!approver) {
          return {
            kind: "error",
            status: 409,
            message: "No administrator or authorized approver is available to approve this exchange.",
          };
        }
        await HrmWorkforceModel.updateShiftExchange(client, request.id, {
          status: "pending_approval",
          targetNote: note ?? null,
          targetRespondedAt: true,
        });
        await HrmWorkforceModel.markShiftTokenUsed(client, tokenRow.id);
        await HrmWorkforceModel.revokeShiftTokens(client, request.id, "target");

        const detailed = await HrmWorkforceModel.findShiftExchangeById(request.id, client);
        if (!detailed) {
          return { kind: "error", status: 404, message: "Shift exchange request not found." };
        }
        const nextToken = await issueToken(client, {
          requestId: request.id,
          recipientType: "approver",
          recipient: approver,
        });

        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "shift_exchange.accepted_by_target",
            entityType: "shift_exchange",
            entityId: request.id,
            oldValues: { status: request.status },
            newValues: { status: "pending_approval" },
            metadata: { approver_user_id: approver.userId },
          },
          client,
        );
        return { kind: "target_accept", request: detailed, approver, nextToken };
      }

      // Approver token path
      if (action === "reject") {
        const updated = await HrmWorkforceModel.updateShiftExchange(client, request.id, {
          status: "rejected",
          approverNote: note ?? null,
          approverId: actor.userId,
          approverDecidedAt: true,
        });
        await HrmWorkforceModel.markShiftTokenUsed(client, tokenRow.id);
        await HrmWorkforceModel.revokeShiftTokens(client, request.id);
        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "shift_exchange.rejected_by_approver",
            entityType: "shift_exchange",
            entityId: request.id,
            oldValues: { status: request.status },
            newValues: { status: updated?.status ?? "rejected" },
          },
          client,
        );
        const detailed = await HrmWorkforceModel.findShiftExchangeById(request.id, client);
        return {
          kind: "final",
          request: detailed!,
          decision: "rejected",
          by: "approver",
        };
      }

      // approve
      const exchangeSchedules = await approveExchangeRequest(client, request, actor.userId);
      const updated = await HrmWorkforceModel.updateShiftExchange(client, request.id, {
        status: "approved",
        approverNote: note ?? null,
        approverId: actor.userId,
        approverDecidedAt: true,
      });
      await HrmWorkforceModel.markShiftTokenUsed(client, tokenRow.id);
      await HrmWorkforceModel.revokeShiftTokens(client, request.id);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "shift_exchange.approved",
          entityType: "shift_exchange",
          entityId: request.id,
          oldValues: { status: request.status },
          newValues: {
            status: updated?.status ?? "approved",
            work_date: request.work_date,
            requester_schedule_id: exchangeSchedules.requesterScheduleId,
            target_schedule_id: exchangeSchedules.targetScheduleId,
          },
        },
        client,
      );
      const detailed = await HrmWorkforceModel.findShiftExchangeById(request.id, client);
      return {
        kind: "final",
        request: detailed!,
        decision: "approved",
        by: "approver",
      };
    });

    if (outcome.kind === "error") {
      throw new AppError(outcome.message, outcome.status);
    }

    if (outcome.kind === "target_accept") {
      const detailed = await HrmWorkforceModel.findShiftExchangeById(outcome.request.id);
      if (detailed) {
        await sendApproverInvite(detailed, outcome.approver, outcome.nextToken);
        await HrmNotificationService.notifyUser({
          userId: detailed.requester_user_id,
          type: "hrm_shift_exchange_accepted_by_target",
          title: "Shift exchange accepted by target",
          body: `${detailed.target_name} accepted your shift exchange for ${detailed.work_date}. It is now awaiting approval.`,
          link: "/employee/schedule",
        });
      }
      return detailed ?? outcome.request;
    }

    if (outcome.decision === "expired") {
      throw new AppError("This shift exchange link has expired.", 410);
    }

    const detailed =
      (await HrmWorkforceModel.findShiftExchangeById(outcome.request.id)) ?? outcome.request;
    await mapAndSendPostDecisionNotifications(
      detailed,
      outcome.decision,
      outcome.by === "target" ? "target" : "approver",
    );
    return detailed;
  },

  /**
   * Dashboard decision endpoint for administrators and employees holding
   * `hrm_shift_exchange` update permission.
   */
  async approverDecision(
    id: string,
    decision: "approve" | "reject",
    note: string | undefined,
    actor: Actor,
  ) {
    const detailed = await withTransaction(async (client) => {
      const request = await HrmWorkforceModel.findShiftExchangeForUpdate(client, id);
      if (!request) throw new AppError("Shift exchange request not found.", 404);
      if (request.status !== "pending_approval") {
        throw new AppError("Only shift exchanges pending approval can be decided.", 409);
      }

      if (decision === "reject") {
        await HrmWorkforceModel.updateShiftExchange(client, id, {
          status: "rejected",
          approverNote: note ?? null,
          approverId: actor.userId,
          approverDecidedAt: true,
        });
      } else {
        const exchangeSchedules = await approveExchangeRequest(client, request, actor.userId);
        await HrmWorkforceModel.updateShiftExchange(client, id, {
          status: "approved",
          approverNote: note ?? null,
          approverId: actor.userId,
          approverDecidedAt: true,
        });
        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "shift_exchange.approved",
            entityType: "shift_exchange",
            entityId: id,
            oldValues: { status: request.status },
            newValues: {
              status: "approved",
              work_date: request.work_date,
              requester_schedule_id: exchangeSchedules.requesterScheduleId,
              target_schedule_id: exchangeSchedules.targetScheduleId,
            },
          },
          client,
        );
      }

      await HrmWorkforceModel.revokeShiftTokens(client, id);
      if (decision === "reject") {
        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "shift_exchange.rejected_by_approver",
            entityType: "shift_exchange",
            entityId: id,
            oldValues: { status: request.status },
            newValues: { status: "rejected" },
            metadata: { note: note ?? null },
          },
          client,
        );
      }
      const result = await HrmWorkforceModel.findShiftExchangeById(id, client);
      if (!result) throw new AppError("Shift exchange request not found.", 404);
      return result;
    });

    await mapAndSendPostDecisionNotifications(
      detailed,
      decision === "approve" ? "approved" : "rejected",
      "approver",
    );
    return detailed;
  },
};

// Keep TokenView type available for future endpoint typing.
export type { TokenView };
