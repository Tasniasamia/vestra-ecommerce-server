import type { PoolClient } from "pg";
import { query, withTransaction } from "../../config/db";
import {
  HrmWorkforceModel,
  type ShiftExchangeWithDetails,
} from "../../models/hrm/workforce.model";
import type { CreateShiftExchangeInput } from "../../validators/hrm.validator";
import type { HrmEmployeeRecord } from "../../types";
import { AppError } from "../../utils/AppError";
import { todayDhaka } from "../../utils/hrm-date";
import { HrmAuditService } from "./audit.service";
import { frontendUrl, hashToken, makeSecureToken } from "./helpers";
import { HrmNotificationService } from "./notification.service";
import { materializeResolvedScheduleForDate } from "./schedule-resolver";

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

async function issueTokenAndNotify(
  client: PoolClient,
  input: {
    requestId: string;
    recipientType: "target" | "approver";
    recipient: Recipient;
    request: ShiftExchangeWithDetails;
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
    body: `${req.requester_name} wants to swap their shift on ${req.requester_work_date} (${req.requester_shift_name}) with your shift on ${req.target_work_date} (${req.target_shift_name}).`,
    link,
    email: true,
    emailSubject: `VESTRA shift exchange request from ${req.requester_name}`,
    emailLines: [
      `${req.requester_name} requested a shift exchange with you.`,
      `Their shift: ${req.requester_shift_name} on ${req.requester_work_date}`,
      `Your shift: ${req.target_shift_name} on ${req.target_work_date}`,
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
    body: `Your exchange request to ${req.target_name} for ${req.target_work_date} was sent.`,
    link: "/employee/shift-exchange",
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
    body: `${req.requester_name} and ${req.target_name} accepted a shift exchange. Approve or reject it from your secure link.`,
    link,
    email: true,
    emailSubject: `VESTRA shift exchange awaiting approval — ${req.requester_name} / ${req.target_name}`,
    emailLines: [
      `${req.target_name} accepted ${req.requester_name}'s shift exchange request.`,
      `${req.requester_name}: ${req.requester_shift_name} on ${req.requester_work_date}`,
      `${req.target_name}: ${req.target_shift_name} on ${req.target_work_date}`,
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
      ? `The shift exchange between ${req.requester_name} and ${req.target_name} was approved. The schedules have been swapped.`
      : decision === "rejected"
        ? `The shift exchange between ${req.requester_name} and ${req.target_name} was rejected.`
        : `The shift exchange between ${req.requester_name} and ${req.target_name} was cancelled.`;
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
      link: "/employee/shift-exchange",
      email: true,
      emailSubject: `VESTRA ${title.toLowerCase()}`,
      emailLines: [
        body,
        `Requester: ${req.requester_name} — ${req.requester_shift_name} on ${req.requester_work_date}`,
        `Target: ${req.target_name} — ${req.target_shift_name} on ${req.target_work_date}`,
        ...(req.approver_note ? [`Decision note: ${req.approver_note}`] : []),
      ],
      emailActionUrl: frontendUrl("/employee/shift-exchange"),
      emailActionLabel: "Open shift exchange",
    });
  }
  void by;
}

export const HrmShiftExchangeService = {
  async create(employee: HrmEmployeeRecord, input: CreateShiftExchangeInput, actor: Actor) {
    const created = await withTransaction(async (client) => {
      if (input.target_employee_id === employee.id) {
        throw new AppError("You cannot request a shift exchange with yourself.", 400);
      }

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
      if (!targetEmployee.email) throw new AppError("Target employee has no email address.", 400);

      // Weekly-pattern schedules are virtual (`derived-YYYY-MM-DD`); an
      // exchange request is a real event, so materialise concrete rows now.
      const resolveScheduleRef = async (
        rawId: string,
        emp: HrmEmployeeRecord,
      ): Promise<string | null> => {
        if (rawId.startsWith("derived-")) {
          const workDate = rawId.slice("derived-".length);
          const materialized = await materializeResolvedScheduleForDate(
            client,
            emp,
            workDate,
            actor.userId,
          );
          return materialized?.id ?? null;
        }
        return rawId;
      };
      const requesterScheduleId = await resolveScheduleRef(
        input.requester_schedule_id,
        employee,
      );
      const targetScheduleId = await resolveScheduleRef(input.target_schedule_id, targetEmployee);
      if (!requesterScheduleId) throw new AppError("Your selected shift was not found.", 404);
      if (!targetScheduleId) throw new AppError("Target shift was not found.", 404);

      const scheduleRows = await client.query<{
        id: string;
        employee_id: string;
        work_date: string;
        status: string;
      }>(
        `SELECT id, employee_id, work_date, status
         FROM employee_schedules
         WHERE id = ANY($1::uuid[])
         FOR UPDATE`,
        [[requesterScheduleId, targetScheduleId]],
      );
      const requesterSchedule = scheduleRows.rows.find((s) => s.id === requesterScheduleId);
      const targetSchedule = scheduleRows.rows.find((s) => s.id === targetScheduleId);
      if (!requesterSchedule) throw new AppError("Your selected shift was not found.", 404);
      if (!targetSchedule) throw new AppError("Target shift was not found.", 404);
      if (requesterSchedule.employee_id !== employee.id) {
        throw new AppError("You can only offer your own shift for exchange.", 403);
      }
      if (targetSchedule.employee_id !== input.target_employee_id) {
        throw new AppError("Target shift does not belong to the selected employee.", 400);
      }
      if (requesterSchedule.status !== "assigned" || targetSchedule.status !== "assigned") {
        throw new AppError("Both shifts must be active upcoming shifts.", 409);
      }
      const today = todayDhaka();
      if (requesterSchedule.work_date < today || targetSchedule.work_date < today) {
        throw new AppError("Only upcoming shifts can be exchanged.", 400);
      }

      const conflict = await client.query(
        `SELECT 1 FROM shift_exchange_requests
         WHERE status IN ('pending_target','pending_approval')
           AND (
             requester_schedule_id = ANY($1::uuid[])
             OR target_schedule_id = ANY($1::uuid[])
           )
         LIMIT 1`,
        [[requesterSchedule.id, targetSchedule.id]],
      );
      if (conflict.rowCount) {
        throw new AppError("An open shift exchange already includes one of these shifts.", 409);
      }

      const request = await HrmWorkforceModel.createShiftExchange(client, {
        requesterEmployeeId: employee.id,
        requesterScheduleId: requesterSchedule.id,
        targetEmployeeId: targetEmployee.id,
        targetScheduleId: targetSchedule.id,
        requesterNote: input.requester_note ?? null,
      });

      const details = await HrmWorkforceModel.findShiftExchangeById(request.id, client);
      if (!details) throw new AppError("Shift exchange request could not be loaded.", 500);

      const token = await issueTokenAndNotify(client, {
        requestId: request.id,
        recipientType: "target",
        recipient: {
          userId: targetEmployee.user_id,
          email: targetEmployee.email,
          fullName: targetEmployee.full_name,
        },
        request: details,
      });

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "shift_exchange.requested",
          entityType: "shift_exchange",
          entityId: request.id,
          newValues: {
            status: request.status,
            requester_schedule_id: request.requester_schedule_id,
            target_schedule_id: request.target_schedule_id,
            target_employee_id: request.target_employee_id,
          },
        },
        client,
      );

      return { request: details, token };
    });

    // Send notifications after commit so links can safely reference committed records.
    if (created.token) {
      const targetRecipient = await query<Recipient>(
        `SELECT u.id AS "userId", u.email, u.full_name AS "fullName"
         FROM employees e JOIN users u ON u.id = e.user_id
         WHERE e.id = $1 LIMIT 1`,
        [input.target_employee_id],
      );
      const recipient = targetRecipient.rows[0];
      if (recipient) {
        await sendTargetInvite(created.request, recipient, created.token, actor);
      }
    }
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
        const nextToken = await issueTokenAndNotify(client, {
          requestId: request.id,
          recipientType: "approver",
          recipient: approver,
          request: detailed,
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

      // approve / accept
      try {
        await HrmWorkforceModel.swapSchedules(client, {
          requesterScheduleId: request.requester_schedule_id,
          targetScheduleId: request.target_schedule_id,
          actorUserId: actor.userId,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        if (msg === "SCHEDULE_NOT_ACTIVE") {
          return {
            kind: "error",
            status: 409,
            message: "One of the shifts is no longer active and cannot be swapped.",
          };
        }
        if (msg === "SCHEDULE_NOT_FOUND") {
          return {
            kind: "error",
            status: 404,
            message: "One of the scheduled shifts could not be found.",
          };
        }
        throw err;
      }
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
            requester_schedule_id: request.requester_schedule_id,
            target_schedule_id: request.target_schedule_id,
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
          body: `${detailed.target_name} accepted your shift exchange. It is now awaiting approval.`,
          link: "/employee/shift-exchange",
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
        try {
          await HrmWorkforceModel.swapSchedules(client, {
            requesterScheduleId: request.requester_schedule_id,
            targetScheduleId: request.target_schedule_id,
            actorUserId: actor.userId,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "";
          if (msg === "SCHEDULE_NOT_ACTIVE") {
            throw new AppError("One of the shifts is no longer active and cannot be swapped.", 409);
          }
          if (msg === "SCHEDULE_NOT_FOUND") {
            throw new AppError("One of the scheduled shifts could not be found.", 404);
          }
          throw err;
        }
        await HrmWorkforceModel.updateShiftExchange(client, id, {
          status: "approved",
          approverNote: note ?? null,
          approverId: actor.userId,
          approverDecidedAt: true,
        });
      }

      await HrmWorkforceModel.revokeShiftTokens(client, id);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action:
            decision === "approve" ? "shift_exchange.approved" : "shift_exchange.rejected_by_approver",
          entityType: "shift_exchange",
          entityId: id,
          oldValues: { status: request.status },
          newValues: { status: decision === "approve" ? "approved" : "rejected" },
          metadata: { note: note ?? null },
        },
        client,
      );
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
