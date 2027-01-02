import crypto from "crypto";
import type Stripe from "stripe";
import type { PoolClient } from "pg";
import { env } from "../../config/env";
import { query, withTransaction } from "../../config/db";
import { HrmEmployeeModel } from "../../models/hrm/employee.model";
import {
  HrmPayrollModel,
  type PayrollItemRecord,
  type PayrollPayoutRecord,
  type PayrollPayoutWithDetails,
  type PayrollPolicyRecord,
  type PayrollRunRecord,
  type PayoutConfirmationTokenRecord,
} from "../../models/hrm/payroll.model";
import { HrmWorkforceModel } from "../../models/hrm/workforce.model";
import type { HrmEmployeeRecord } from "../../types";
import { resolveScheduleCalendar } from "./schedule-resolver";
import type {
  CreatePayrollAdjustmentInput,
  CreatePayrollPolicyInput,
  CreatePayrollRunInput,
  CreatePayoutInput,
} from "../../validators/hrm.validator";
import { AppError } from "../../utils/AppError";
import { monthRange } from "../../utils/hrm-date";
import { HrmAuditService } from "./audit.service";
import {
  createPayoutStripeCheckoutSession,
  expirePayoutStripeSession,
  frontendBaseUrl,
  isPayoutProviderCode,
  listPayoutProviders,
  resolveStripeSecretKey,
  retrievePayoutStripeSession,
  stripePayoutCancelUrl,
  stripePayoutSuccessUrl,
} from "./payout-provider";
import {
  calculatePayrollItem,
  type PayrollAdjustmentSnapshot,
  type PayrollEmployeeSnapshot,
  type PayrollPolicyValues,
} from "./payroll-calculator";
import {
  frontendUrl,
  hashToken,
  isUniqueViolation,
  makePayoutToken,
  round2,
} from "./helpers";
import { HrmNotificationService } from "./notification.service";
import { sendHrmEmail } from "../mail.service";

interface Actor {
  userId: string;
  email: string;
  employeeId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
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

function policyToValues(policy: PayrollPolicyRecord): PayrollPolicyValues {
  return {
    currency: policy.currency,
    lateGraceMinutes: Number(policy.late_grace_minutes),
    earlyLeaveGraceMinutes: Number(policy.early_leave_grace_minutes),
    latePenaltyAmount: Number(policy.late_penalty_amount),
    earlyLeavePenaltyAmount: Number(policy.early_leave_penalty_amount),
    lateFreeOccurrences: Number(policy.late_free_occurrences),
    absencePenaltyMultiplier: Number(policy.absence_penalty_multiplier),
    unpaidLeavePenaltyMultiplier: Number(policy.unpaid_leave_penalty_multiplier),
    overtimeMultiplier: Number(policy.overtime_multiplier),
    weeklyOffDays: Array.isArray(policy.weekly_off_days)
      ? policy.weekly_off_days.map((d) => Number(d))
      : [],
    standardWorkdayMinutes: Number(policy.standard_workday_minutes),
    netPayFloorZero: Boolean(policy.net_pay_floor_zero),
    lateDeductionMethod:
      policy.late_deduction_method === "flat_per_occurrence"
        ? "flat_per_occurrence"
        : "per_minute",
  };
}

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/**
 * Recalculate all items & totals for a locked run inside an existing transaction.
 * Caller must have locked the run row and confirmed it is editable.
 */
async function recalculateRunInTransaction(
  client: PoolClient,
  run: PayrollRunRecord,
  actorUserId: string,
): Promise<{ totalGross: number; totalDeductions: number; totalNet: number }> {
  const policy = await HrmPayrollModel.findPolicyById(run.policy_version_id, client);
  if (!policy) throw new AppError("Payroll policy for this run was not found.", 404);

  await HrmPayrollModel.deleteItemsForRun(client, run.id);

  const employees = await HrmEmployeeModel.listEligibleForPayroll(
    run.period_start,
    run.period_end,
    client,
  );
  // Sequential queries on the shared transaction client (pg clients cannot
  // safely execute concurrent queries).
  const holidays = await HrmWorkforceModel.listHolidaysInRange(
    run.period_start,
    run.period_end,
    client,
  );
  const specialWorkingDays = await HrmWorkforceModel.listSpecialWorkingDaysInRange(
    run.period_start,
    run.period_end,
    client,
  );
  const holidaySnapshots = holidays.map((h) => ({
    holidayDate: h.holiday_date,
    name: h.name,
    isPaid: h.is_paid,
  }));
  const specialWorkingDaySnapshots = specialWorkingDays.map((d) => ({
    workDate: d.work_date,
    name: d.name,
  }));
  const adjustments = await HrmPayrollModel.listAdjustments(run.id, client);
  const adjustmentsByEmployee = new Map<string, PayrollAdjustmentSnapshot[]>();
  for (const adj of adjustments) {
    const list = adjustmentsByEmployee.get(adj.employee_id) ?? [];
    list.push({
      kind: adj.kind,
      label: adj.label,
      amount: Number(adj.amount),
    });
    adjustmentsByEmployee.set(adj.employee_id, list);
  }

  let totalGross = 0;
  let totalDeductions = 0;
  let totalNet = 0;

  for (const emp of employees) {
    const attendance = await HrmWorkforceModel.listAttendanceForPeriod(
      emp.id,
      run.period_start,
      run.period_end,
      client,
    );
    const leaves = await HrmWorkforceModel.listApprovedLeavesForEmployeeInRange(
      emp.id,
      run.period_start,
      run.period_end,
      client,
    );
    const employeeRecord: HrmEmployeeRecord = {
      id: emp.id,
      user_id: emp.user_id,
      employee_code: emp.employee_code,
      department: emp.department,
      designation: emp.designation,
      salary: emp.fallback_salary,
      joined_at: emp.joined_at,
      status: (emp.status as HrmEmployeeRecord["status"]) ?? "active",
      manager_id: null,
      employment_type: emp.employment_type ?? "full_time",
      assigned_shift_id: emp.assigned_shift_id ?? null,
      working_days: emp.working_days ?? null,
      weekend_days: emp.weekend_days ?? null,
      schedule_start_time: emp.schedule_start_time ?? null,
      schedule_end_time: emp.schedule_end_time ?? null,
      schedule_break_minutes: emp.schedule_break_minutes ?? null,
      schedule_crosses_midnight: emp.schedule_crosses_midnight ?? null,
      schedule_custom_enabled: emp.schedule_custom_enabled ?? false,
      work_location: null,
      present_address: null,
      termination_date: emp.termination_date,
      created_by: null,
      updated_by: null,
      created_at: "",
      updated_at: "",
    };
    const scheduleCalendar = await resolveScheduleCalendar(
      employeeRecord,
      run.period_start,
      run.period_end,
      client,
    );
    const scheduledDates = scheduleCalendar.days
      .filter((day) => day.resolved !== null)
      .map((day) => day.date);
    const swappedAwayDates = scheduleCalendar.days
      .filter((day) => day.explicitSwapped && day.resolved === null)
      .map((day) => day.date);
    const workConfig = scheduleCalendar.config;

    const useRevision =
      emp.salary_revision_id !== null && emp.basic_salary !== null && emp.basic_salary !== undefined;
    const snapshot: PayrollEmployeeSnapshot = {
      id: emp.id,
      employeeCode: emp.employee_code,
      employeeName: emp.full_name,
      department: emp.department,
      designation: emp.designation,
      joinedAt: emp.joined_at,
      terminationDate: emp.termination_date,
      salaryRevisionId: useRevision ? emp.salary_revision_id : null,
      currency: useRevision && emp.salary_currency ? emp.salary_currency : policy.currency,
      basicSalary: useRevision ? Number(emp.basic_salary ?? 0) : Number(emp.fallback_salary ?? 0),
      houseRentAllowance: useRevision ? Number(emp.house_rent_allowance ?? 0) : 0,
      medicalAllowance: useRevision ? Number(emp.medical_allowance ?? 0) : 0,
      transportAllowance: useRevision ? Number(emp.transport_allowance ?? 0) : 0,
      otherAllowances: useRevision ? Number(emp.other_allowances ?? 0) : 0,
    };

    const result = calculatePayrollItem({
      periodStart: run.period_start,
      periodEnd: run.period_end,
      policy: policyToValues(policy),
      employee: snapshot,
      attendance: attendance.map((a) => {
        const minuteLate = Number(a.late_minutes) || 0;
        const minuteEarly = Number(a.early_leave_minutes) || 0;
        const minuteOvertime = Number(a.overtime_minutes) || 0;
        const secondLate = Number((a as { late_seconds?: number }).late_seconds) || 0;
        const secondEarly = Number((a as { early_leave_seconds?: number }).early_leave_seconds) || 0;
        const secondOvertime =
          Number((a as { overtime_seconds?: number }).overtime_seconds) || 0;
        return {
          workDate: a.work_date,
          status: a.status,
          lateMinutes: minuteLate,
          earlyLeaveMinutes: minuteEarly,
          overtimeMinutes: minuteOvertime,
          // Legacy rows created before second-level columns existed have 0
          // seconds; fall back to their recorded whole minutes.
          lateSeconds: secondLate > 0 ? secondLate : minuteLate * 60,
          earlyLeaveSeconds: secondEarly > 0 ? secondEarly : minuteEarly * 60,
          overtimeSeconds: secondOvertime > 0 ? secondOvertime : minuteOvertime * 60,
        };
      }),
      leaves: leaves.map((l) => ({
        id: l.id,
        startDate: l.start_date,
        endDate: l.end_date,
        isPaid: l.is_paid,
        leaveTypeName: l.leave_type_name,
        isPartialDay: Boolean(l.is_partial_day),
        partialHours: l.partial_hours !== null && l.partial_hours !== undefined ? Number(l.partial_hours) : null,
      })),
      holidays: holidaySnapshots,
      specialWorkingDays: specialWorkingDaySnapshots,
      scheduledDates,
      swappedAwayDates,
      workSchedule: {
        workingDays: workConfig.workingDays,
        weekendDays: workConfig.weekendDays,
        dailyWorkingMinutes: workConfig.shift.dailyWorkingMinutes,
        shiftName: workConfig.shift.shiftName,
        startTime: workConfig.shift.startTime,
        endTime: workConfig.shift.endTime,
        breakMinutes: workConfig.shift.breakMinutes,
        employmentType: workConfig.employmentType,
        source:
          workConfig.shift.source !== "none"
            ? workConfig.shift.source
            : workConfig.workingDays
              ? "weekly_pattern"
              : null,
      },
      adjustments: adjustmentsByEmployee.get(emp.id) ?? [],
    });

    await HrmPayrollModel.insertItem(client, run.id, {
      employeeId: emp.id,
      employeeCode: snapshot.employeeCode,
      employeeName: snapshot.employeeName,
      department: snapshot.department,
      designation: snapshot.designation,
      joinedAt: snapshot.joinedAt,
      salaryRevisionId: snapshot.salaryRevisionId,
      ...result,
    });

    totalGross += round2(result.proratedGross + result.overtimePay + result.adjustmentsAddition);
    totalDeductions += result.totalDeductions;
    totalNet += result.netPay;
  }

  const totals = {
    totalGross: round2(totalGross),
    totalDeductions: round2(totalDeductions),
    totalNet: round2(totalNet),
  };

  await HrmPayrollModel.markRunCalculated(client, run.id, {
    ...totals,
    calculatedBy: actorUserId,
  });

  return totals;
}

async function getRunDetailOrThrow(id: string) {
  const run = await HrmPayrollModel.findRunById(id);
  if (!run || run.archived_at) throw new AppError("Payroll run not found.", 404);
  const [policy, items, adjustments, payouts] = await Promise.all([
    HrmPayrollModel.findPolicyById(run.policy_version_id),
    HrmPayrollModel.listItems(id),
    HrmPayrollModel.listAdjustments(id),
    HrmPayrollModel.listPayouts({ runId: id, page: 1, limit: 100 }),
  ]);
  return {
    run,
    policy,
    items,
    adjustments,
    payouts: payouts.payouts,
  };
}

async function getPayoutDetailOrThrow(id: string) {
  const payout = await HrmPayrollModel.findPayoutWithDetails(id);
  if (!payout || payout.archived_at) throw new AppError("Payout not found.", 404);
  const ledger = await HrmPayrollModel.listPayoutLedger(id);
  return { payout, ledger };
}

async function notifyPayoutPaid(detail: Awaited<ReturnType<typeof getPayoutDetailOrThrow>>) {
  const isEmployeeConfirmed =
    detail.payout.payment_status === "employee_confirmed" || detail.payout.provider === "cash";
  const periodLabel = `${MONTH_NAMES[detail.payout.period_month - 1]} ${detail.payout.period_year}`;
  const amountLabel = `${detail.payout.currency} ${Number(detail.payout.amount).toFixed(2)}`;
  const body = isEmployeeConfirmed
    ? `Your cash salary payout of ${amountLabel} for ${periodLabel} has been recorded as confirmed by you. This is an employee confirmation, not a gateway-verified money transfer.`
    : `Your salary payout of ${amountLabel} for ${periodLabel} has been verified and paid through Stripe.`;
  await HrmNotificationService.notifyUser({
    userId: detail.payout.employee_user_id,
    type: "hrm_payout_paid",
    title: isEmployeeConfirmed
      ? "Cash payout confirmation recorded"
      : "Salary payout verified via Stripe",
    body,
    link: "/employee/payslips",
    email: true,
    emailSubject: isEmployeeConfirmed
      ? "VESTRA cash payout confirmation recorded"
      : "VESTRA salary payout completed via Stripe",
    emailLines: [
      `Period: ${periodLabel}`,
      `Amount: ${amountLabel}`,
      `Payment method: ${isEmployeeConfirmed ? "Cash (employee-confirmed)" : "Stripe Checkout"}`,
      `Reference: ${detail.payout.provider_reference ?? "—"}`,
      ...(isEmployeeConfirmed
        ? ["This records your confirmation of cash receipt; it is not a gateway-verified transfer."]
        : ["Payment was verified by Stripe through webhook/backend confirmation."]),
    ],
    emailActionUrl: "/employee/payslips",
    emailActionLabel: "View payslips",
  });
}

async function insertPayoutLedger(
  client: PoolClient,
  payout: PayrollPayoutRecord,
  memo: string,
  createdBy: string | null,
): Promise<string> {
  const entryGroup = crypto.randomUUID();
  const amount = Number(payout.amount);
  await HrmPayrollModel.insertLedgerEntries(client, [
    {
      entryGroup,
      payoutId: payout.id,
      account: "payroll_expense",
      direction: "D",
      amount,
      currency: payout.currency,
      memo,
      createdBy,
    },
    {
      entryGroup,
      payoutId: payout.id,
      account: "cash_bank",
      direction: "C",
      amount,
      currency: payout.currency,
      memo,
      createdBy,
    },
  ]);
  return entryGroup;
}

/**
 * Mark a pending Stripe payout paid from verified Stripe data. Idempotent:
 * repeated webhook deliveries or verify calls return changed=false after the
 * first pending -> paid transition, and ledger entries are written exactly once.
 */
async function finalizeStripePayoutPaid(
  payoutId: string,
  input: {
    sessionId?: string | null;
    paymentIntentId?: string | null;
    stripePaymentStatus?: string | null;
    paidAt?: string | null;
    actorUserId?: string | null;
    actorEmail?: string | null;
    source: string;
  },
): Promise<{ changed: boolean; status: string }> {
  let changed = false;
  let status = "pending";
  await withTransaction(async (client) => {
    const payout = await HrmPayrollModel.findPayoutForUpdate(client, payoutId);
    if (!payout || payout.archived_at) {
      status = "missing";
      return;
    }
    if (payout.status === "paid") {
      status = "paid";
      return;
    }
    if (payout.status !== "pending") {
      status = payout.status;
      return;
    }
    const reference =
      input.paymentIntentId ||
      input.sessionId ||
      payout.stripe_payment_intent_id ||
      payout.stripe_checkout_session_id ||
      payout.provider_reference ||
      `stripe:${payout.id}`;
    const updated = await HrmPayrollModel.recordPayoutPaid(client, payout.id, {
      providerReference: reference,
      transactionReference: reference,
      paymentIntentId: input.paymentIntentId ?? payout.stripe_payment_intent_id ?? null,
      stripePaymentStatus: input.stripePaymentStatus ?? "paid",
      paymentMethod: "stripe",
      paymentStatus: "paid",
      note: [payout.note, "Verified by Stripe (webhook/backend session verification)."]
        .filter(Boolean)
        .join("\n"),
      paidAt: input.paidAt ?? new Date().toISOString(),
      approvedBy: input.actorUserId ?? null,
      destinationMasked: null,
    });
    if (!updated) {
      status = "pending";
      return;
    }
    await HrmPayrollModel.markItemPaid(client, updated.payroll_item_id);
    await HrmPayrollModel.tryMarkRunPaid(client, updated.payroll_run_id);
    const ledgerGroup = await insertPayoutLedger(
      client,
      updated,
      `Salary payout verified via Stripe Checkout — ${reference}`,
      input.actorUserId ?? null,
    );
    await HrmAuditService.record(
      {
        actorUserId: input.actorUserId ?? null,
        actorEmail: input.actorEmail ?? null,
        action: "payroll_payout.stripe_paid",
        entityType: "payroll_payout",
        entityId: payout.id,
        oldValues: { status: payout.status, payment_status: payout.payment_status },
        newValues: {
          status: updated.status,
          payment_status: updated.payment_status,
          provider_reference: updated.provider_reference,
          transaction_reference: updated.transaction_reference,
          stripe_checkout_session_id: updated.stripe_checkout_session_id,
          stripe_payment_intent_id: updated.stripe_payment_intent_id,
          stripe_payment_status: updated.stripe_payment_status,
          paid_at: updated.paid_at,
          ledger_group: ledgerGroup,
        },
        metadata: {
          source: input.source,
          gateway_verified: true,
          provider: "stripe",
        },
      },
      client,
    );
    changed = true;
    status = "paid";
  });
  return { changed, status };
}

async function markStripePayoutInactive(
  payoutId: string,
  input: {
    status: "failed" | "cancelled";
    stripePaymentStatus?: string | null;
    failureReason?: string | null;
    note?: string | null;
    source: string;
  },
): Promise<{ changed: boolean; status: string }> {
  let changed = false;
  let status: string = input.status;
  await withTransaction(async (client) => {
    const payout = await HrmPayrollModel.findPayoutForUpdate(client, payoutId);
    if (!payout || payout.archived_at) {
      status = "missing";
      return;
    }
    if (payout.status !== "pending") {
      status = payout.status;
      return;
    }
    const updated = await HrmPayrollModel.failPayout(client, payout.id, {
      status: input.status,
      paymentStatus: input.status,
      stripePaymentStatus: input.stripePaymentStatus ?? null,
      failureReason: input.failureReason ?? null,
      note: input.note ?? null,
    });
    if (!updated) {
      status = "pending";
      return;
    }
    await HrmAuditService.record(
      {
        actorUserId: null,
        actorEmail: null,
        action:
          input.status === "failed"
            ? "payroll_payout.stripe_failed"
            : "payroll_payout.stripe_cancelled",
        entityType: "payroll_payout",
        entityId: payout.id,
        oldValues: { status: payout.status, payment_status: payout.payment_status },
        newValues: {
          status: updated.status,
          payment_status: updated.payment_status,
          stripe_payment_status: updated.stripe_payment_status,
          failure_reason: updated.failure_reason,
        },
        metadata: { source: input.source },
      },
      client,
    );
    changed = true;
    status = input.status;
  });
  return { changed, status };
}

async function markPendingPayoutFailedAfterStripeError(
  payout: PayrollPayoutRecord,
  message: string,
  actor: Actor,
): Promise<void> {
  await withTransaction(async (client) => {
    const locked = await HrmPayrollModel.findPayoutForUpdate(client, payout.id);
    if (!locked || locked.status !== "pending") return;
    const updated = await HrmPayrollModel.failPayout(client, locked.id, {
      status: "failed",
      paymentStatus: "failed",
      failureReason: message,
      note: [locked.note, `Stripe Checkout Session creation failed: ${message}`]
        .filter(Boolean)
        .join("\n"),
      actorUserId: actor.userId,
    });
    if (!updated) return;
    await HrmAuditService.record(
      {
        ...actorAudit(actor),
        action: "payroll_payout.failed",
        entityType: "payroll_payout",
        entityId: locked.id,
        oldValues: { status: locked.status },
        newValues: {
          status: updated.status,
          payment_status: updated.payment_status,
          failure_reason: updated.failure_reason,
        },
        metadata: { provider: "stripe", stage: "checkout_session" },
      },
      client,
    );
  });
}

function payoutTokenUsability(
  token: Pick<PayoutConfirmationTokenRecord, "revoked_at" | "used_at" | "cancelled_at" | "expires_at">,
): "ok" | "revoked" | "used" | "cancelled" | "expired" {
  if (token.revoked_at) return "revoked";
  if (token.used_at) return "used";
  if (token.cancelled_at) return "cancelled";
  if (new Date(token.expires_at).getTime() <= Date.now()) return "expired";
  return "ok";
}

function throwIfPayoutTokenUnusable(
  token: Pick<PayoutConfirmationTokenRecord, "revoked_at" | "used_at" | "cancelled_at" | "expires_at">,
): void {
  const usability = payoutTokenUsability(token);
  if (usability === "revoked") {
    throw new AppError("This payout confirmation link has been revoked.", 410);
  }
  if (usability === "used") {
    throw new AppError("This payout confirmation link has already been used.", 410);
  }
  if (usability === "cancelled") {
    throw new AppError("This payout confirmation link has been cancelled.", 410);
  }
  if (usability === "expired") {
    throw new AppError("This payout confirmation link has expired.", 410);
  }
}

async function loadPendingCashPayoutForToken(
  tokenRow: PayoutConfirmationTokenRecord,
  userId: string,
): Promise<PayrollPayoutWithDetails> {
  if (tokenRow.user_id !== userId) {
    throw new AppError("This payout confirmation link belongs to a different account.", 403);
  }
  throwIfPayoutTokenUnusable(tokenRow);
  const detail = await HrmPayrollModel.findPayoutWithDetails(tokenRow.payout_id);
  if (!detail || detail.archived_at) {
    throw new AppError("Payout not found.", 404);
  }
  if (detail.provider !== "cash") {
    throw new AppError("This link is not a cash payout confirmation link.", 400);
  }
  if (detail.status !== "pending" || detail.payment_status !== "pending") {
    throw new AppError("This payout is no longer awaiting confirmation.", 409);
  }
  return detail;
}

export const HrmPayrollService = {
  async listProviders() {
    return listPayoutProviders();
  },

  /* ------------------------------ Policies ------------------------------ */
  async listPolicies() {
    return HrmPayrollModel.listPolicies();
  },

  async createPolicy(input: CreatePayrollPolicyInput, actor: Actor) {
    const weeklyOffDays = Array.from(new Set(input.weekly_off_days)).sort((a, b) => a - b);
    try {
      const policy = await withTransaction(async (client) => {
        const created = await HrmPayrollModel.createPolicy(client, {
          effectiveFrom: input.effective_from,
          currency: input.currency,
          lateGraceMinutes: input.late_grace_minutes,
          earlyLeaveGraceMinutes: input.early_leave_grace_minutes,
          latePenaltyAmount: input.late_penalty_amount,
          earlyLeavePenaltyAmount: input.early_leave_penalty_amount,
          lateFreeOccurrences: input.late_free_occurrences,
          absencePenaltyMultiplier: input.absence_penalty_multiplier,
          unpaidLeavePenaltyMultiplier: input.unpaid_leave_penalty_multiplier,
          overtimeMultiplier: input.overtime_multiplier,
          weeklyOffDays,
          standardWorkdayMinutes: input.standard_workday_minutes,
          netPayFloorZero: input.net_pay_floor_zero,
          lateDeductionMethod: input.late_deduction_method,
          notes: input.notes ?? null,
          createdBy: actor.userId,
        });
        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "payroll_policy.created",
            entityType: "payroll_policy",
            entityId: created.id,
            newValues: created,
          },
          client,
        );
        return created;
      });
      return policy;
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppError("A payroll policy with that version already exists. Please retry.", 409);
      }
      throw err;
    }
  },

  /* -------------------------------- Runs -------------------------------- */
  async listRuns(filters: {
    year?: number;
    status?: string;
    page: number;
    limit: number;
  }) {
    return HrmPayrollModel.listRuns({
      year: filters.year,
      status: filters.status,
      page: filters.page,
      limit: filters.limit,
    });
  },

  async getRunDetail(id: string) {
    return getRunDetailOrThrow(id);
  },

  async createRun(input: CreatePayrollRunInput, actor: Actor) {
    const range = monthRange(input.year, input.month);
    const payDate = input.pay_date ?? range.payDate;

    try {
      const run = await withTransaction(async (client) => {
        let policy: PayrollPolicyRecord | null = null;
        if (input.policy_version_id) {
          policy = await HrmPayrollModel.findPolicyById(input.policy_version_id, client);
          if (!policy) throw new AppError("Selected payroll policy was not found.", 404);
          if (policy.effective_from > range.end) {
            throw new AppError(
              "Selected payroll policy is not effective within this payroll period.",
              400,
            );
          }
        } else {
          policy = await HrmPayrollModel.findLatestPolicyForPeriod(range.end, client);
          if (!policy) {
            throw new AppError(
              "No payroll policy is configured. Create a payroll policy before creating a run.",
              400,
            );
          }
        }

        let created: PayrollRunRecord;
        try {
          created = await HrmPayrollModel.createRun(client, {
            year: input.year,
            month: input.month,
            periodStart: range.start,
            periodEnd: range.end,
            payDate,
            policyVersionId: policy.id,
            currency: policy.currency,
            notes: input.notes ?? null,
            createdBy: actor.userId,
          });
        } catch (err) {
          if (isUniqueViolation(err)) {
            throw new AppError(
              `An active payroll run already exists for ${MONTH_NAMES[input.month - 1]} ${input.year}.`,
              409,
            );
          }
          throw err;
        }

        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "payroll_run.created",
            entityType: "payroll_run",
            entityId: created.id,
            newValues: created,
          },
          client,
        );
        return created;
      });

      return getRunDetailOrThrow(run.id);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppError("An active payroll run already exists for this period.", 409);
      }
      throw err;
    }
  },

  async calculateRun(id: string, actor: Actor) {
    await withTransaction(async (client) => {
      const run = await HrmPayrollModel.findRunForUpdate(client, id);
      if (!run || run.archived_at) throw new AppError("Payroll run not found.", 404);
      if (run.status !== "draft" && run.status !== "calculated") {
        throw new AppError(
          `Payroll run cannot be calculated while its status is '${run.status}'.`,
          409,
        );
      }
      const totals = await recalculateRunInTransaction(client, run, actor.userId);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "payroll_run.calculated",
          entityType: "payroll_run",
          entityId: id,
          oldValues: {
            status: run.status,
            total_gross: run.total_gross,
            total_deductions: run.total_deductions,
            total_net: run.total_net,
          },
          newValues: { status: "calculated", ...totals },
        },
        client,
      );
    });
    return getRunDetailOrThrow(id);
  },

  async approveRun(id: string, actor: Actor) {
    const result = await withTransaction(async (client) => {
      const run = await HrmPayrollModel.findRunForUpdate(client, id);
      if (!run || run.archived_at) throw new AppError("Payroll run not found.", 404);
      if (run.status !== "calculated") {
        throw new AppError("Only a calculated payroll run can be approved.", 409);
      }
      const items = await HrmPayrollModel.listItems(id, client);
      if (items.length === 0) {
        throw new AppError("Payroll run has no calculated items to approve. Calculate it first.", 400);
      }
      await HrmPayrollModel.approveItemsForRun(client, id);
      const approved = await HrmPayrollModel.markRunApproved(client, id, actor.userId);
      if (!approved) throw new AppError("Payroll run could not be approved.", 409);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "payroll_run.approved",
          entityType: "payroll_run",
          entityId: id,
          oldValues: { status: run.status },
          newValues: { status: "approved", item_count: items.length },
        },
        client,
      );
      return { run: approved, items };
    });

    // Notify employees after approval commits.
    for (const item of result.items) {
      const employee = await HrmEmployeeModel.findById(item.employee_id).catch(() => null);
      if (!employee) continue;
      await HrmNotificationService.notifyUser({
        userId: employee.user_id,
        type: "hrm_payslip_available",
        title: "Payslip available",
        body: `Your payslip for ${MONTH_NAMES[result.run.period_month - 1]} ${result.run.period_year} is now available. Net pay: ${item.currency} ${Number(item.net_pay).toFixed(2)}.`,
        link: "/employee/payslips",
        email: true,
        emailSubject: `VESTRA payslip — ${MONTH_NAMES[result.run.period_month - 1]} ${result.run.period_year}`,
        emailLines: [
          `Period: ${MONTH_NAMES[result.run.period_month - 1]} ${result.run.period_year}`,
          `Gross pay: ${item.currency} ${round2(Number(item.prorated_gross) + Number(item.overtime_pay) + Number(item.adjustments_addition)).toFixed(2)}`,
          `Deductions: ${item.currency} ${Number(item.total_deductions).toFixed(2)}`,
          `Net pay: ${item.currency} ${Number(item.net_pay).toFixed(2)}`,
        ],
        emailActionUrl: "/employee/payslips",
        emailActionLabel: "View payslip",
      });
    }

    return getRunDetailOrThrow(id);
  },

  async cancelRun(id: string, actor: Actor) {
    await withTransaction(async (client) => {
      const run = await HrmPayrollModel.findRunForUpdate(client, id);
      if (!run || run.archived_at) throw new AppError("Payroll run not found.", 404);
      if (run.status === "paid") {
        throw new AppError("A paid payroll run cannot be cancelled.", 409);
      }
      const activePayouts = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM payroll_payouts
         WHERE payroll_run_id = $1 AND status IN ('pending','paid')`,
        [id],
      );
      if (Number(activePayouts.rows[0]?.count ?? 0) > 0) {
        throw new AppError(
          "Payroll run has active or completed payouts and cannot be cancelled.",
          409,
        );
      }
      if (run.status === "cancelled") {
        throw new AppError("Payroll run is already cancelled.", 409);
      }
      await HrmPayrollModel.markRunCancelled(client, id);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "payroll_run.cancelled",
          entityType: "payroll_run",
          entityId: id,
          oldValues: { status: run.status },
          newValues: { status: "cancelled" },
        },
        client,
      );
    });
    return getRunDetailOrThrow(id);
  },

  /**
   * Admin-only removal of a payroll run.
   * - No completed payment (no paid payout / ledger entry): safely hard-delete
   *   the run with its items, adjustments and non-paid payouts. Employee,
   *   attendance, leave and salary history are untouched.
   * - Completed payments exist: preserve the paid payouts + ledger as an audit
   *   trail and archive the run so it disappears from active payroll lists and
   *   no longer blocks the period. Any still-pending payouts are cancelled.
   */
  async deleteRun(id: string, actor: Actor) {
    return withTransaction(async (client) => {
      const run = await HrmPayrollModel.findRunForUpdate(client, id);
      if (!run) throw new AppError("Payroll run not found.", 404);
      if (run.archived_at) {
        throw new AppError("Payroll run has already been deleted/archived.", 409);
      }

      const payoutsRes = await client.query<
        PayrollPayoutRecord & { ledger_entries: number }
      >(
        `SELECT pp.*,
                (SELECT COUNT(*)::int FROM payout_ledger_entries l WHERE l.payout_id = pp.id) AS ledger_entries
         FROM payroll_payouts pp
         WHERE pp.payroll_run_id = $1
         FOR UPDATE OF pp`,
        [id],
      );
      const payouts = payoutsRes.rows;
      const ledgerCountRes = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM payout_ledger_entries l
         JOIN payroll_payouts pp ON pp.id = l.payout_id
         WHERE pp.payroll_run_id = $1`,
        [id],
      );
      const ledgerCount = Number(ledgerCountRes.rows[0]?.count ?? 0);
      const paidPayouts = payouts.filter((p) => p.status === "paid");
      const hasCompletedPayment =
        paidPayouts.length > 0 || ledgerCount > 0 || payouts.some((p) => p.ledger_entries > 0);

      if (hasCompletedPayment) {
        // Cancel pending payouts only; paid payouts and ledger entries remain.
        const pendingPayouts = payouts.filter((p) => p.status === "pending");
        const archiveReason = `Payroll run ${run.period_year}-${String(run.period_month).padStart(2, "0")} archived by admin`;
        for (const pending of pendingPayouts) {
          if (pending.provider === "stripe" && pending.stripe_checkout_session_id) {
            try {
              await expirePayoutStripeSession(pending.stripe_checkout_session_id);
            } catch (err) {
              let settledSession: Stripe.Checkout.Session | null = null;
              try {
                settledSession = await retrievePayoutStripeSession(
                  pending.stripe_checkout_session_id,
                );
              } catch {
                settledSession = null;
              }
              if (settledSession?.payment_status === "paid") {
                throw new AppError(
                  "A pending Stripe payout has already been paid. Refresh the payroll run before deleting it.",
                  409,
                );
              }
              if (settledSession?.status !== "expired") {
                throw new AppError(
                  err instanceof Error
                    ? `Pending Stripe payout could not be cancelled: ${err.message}`
                    : "Pending Stripe payout could not be cancelled.",
                  409,
                );
              }
            }
          }
          if (pending.provider === "cash") {
            await HrmPayrollModel.revokePayoutTokens(client, pending.id);
          }
          await HrmPayrollModel.failPayout(client, pending.id, {
            status: "cancelled",
            paymentStatus: "cancelled",
            stripePaymentStatus:
              pending.provider === "stripe" ? "expired" : pending.stripe_payment_status,
            failureReason: archiveReason,
            note: "Cancelled because payroll run was archived",
            actorUserId: actor.userId,
          });
        }
        const archived = await HrmPayrollModel.archiveRun(client, id, actor.userId);
        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "payroll_run.archived",
            entityType: "payroll_run",
            entityId: id,
            oldValues: run,
            newValues: archived,
            metadata: {
              reason: "Completed payments preserved for audit trail",
              paid_payouts_preserved: paidPayouts.length,
              ledger_entries_preserved: ledgerCount,
              pending_payouts_cancelled: pendingPayouts.length,
              paid_payout_ids: paidPayouts.map((p) => p.id),
            },
          },
          client,
        );
        return {
          id,
          mode: "archived" as const,
          paid_payouts_preserved: paidPayouts.length,
          ledger_entries_preserved: ledgerCount,
          pending_payouts_cancelled: pendingPayouts.length,
        };
      }

      // No completed payments: safe hard delete in FK order.
      const adjustments = await HrmPayrollModel.listAdjustments(id, client);
      const itemCountRes = await client.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM payroll_items WHERE payroll_run_id = $1",
        [id],
      );
      const itemCount = Number(itemCountRes.rows[0]?.count ?? 0);

      await client.query(
        `DELETE FROM payout_ledger_entries
         WHERE payout_id IN (SELECT id FROM payroll_payouts WHERE payroll_run_id = $1)`,
        [id],
      );
      await client.query("DELETE FROM payroll_payouts WHERE payroll_run_id = $1", [id]);
      await client.query("DELETE FROM payroll_adjustments WHERE payroll_run_id = $1", [id]);
      await client.query("DELETE FROM payroll_items WHERE payroll_run_id = $1", [id]);
      const deleted = await client.query("DELETE FROM payroll_runs WHERE id = $1", [id]);
      if (!deleted.rowCount) throw new AppError("Payroll run could not be deleted.", 409);

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "payroll_run.deleted",
          entityType: "payroll_run",
          entityId: id,
          oldValues: run,
          metadata: {
            items_deleted: itemCount,
            adjustments_deleted: adjustments.length,
            payouts_deleted: payouts.length,
            payouts: payouts.map((p) => ({
              id: p.id,
              status: p.status,
              amount: p.amount,
              employee_id: p.employee_id,
            })),
            adjustments: adjustments.map((a) => ({
              id: a.id,
              employee_id: a.employee_id,
              kind: a.kind,
              label: a.label,
              amount: a.amount,
            })),
          },
        },
        client,
      );
      return {
        id,
        mode: "deleted" as const,
        items_deleted: itemCount,
        adjustments_deleted: adjustments.length,
        payouts_deleted: payouts.length,
      };
    });
  },

  /* ----------------------------- Adjustments ---------------------------- */
  async addAdjustment(
    runId: string,
    input: CreatePayrollAdjustmentInput,
    actor: Actor,
  ) {
    let adjustmentId = "";
    let duplicate = false;

    await withTransaction(async (client) => {
      const run = await HrmPayrollModel.findRunForUpdate(client, runId);
      if (!run || run.archived_at) throw new AppError("Payroll run not found.", 404);
      if (run.status !== "calculated") {
        throw new AppError(
          "Adjustments can only be added while the payroll run is in calculated status.",
          409,
        );
      }

      if (input.idempotency_key) {
        const existing = await HrmPayrollModel.findAdjustmentByKey(input.idempotency_key, client);
        if (existing) {
          if (existing.payroll_run_id !== runId || existing.employee_id !== input.employee_id) {
            throw new AppError("This idempotency key was already used for another adjustment.", 409);
          }
          adjustmentId = existing.id;
          duplicate = true;
          return;
        }
      }

      const employee = await HrmEmployeeModel.findById(input.employee_id, client);
      if (!employee) throw new AppError("Employee not found.", 404);

      let adjustment;
      try {
        adjustment = await HrmPayrollModel.createAdjustment(client, {
          runId,
          employeeId: input.employee_id,
          kind: input.kind,
          label: input.label,
          amount: input.amount,
          reason: input.reason ?? null,
          idempotencyKey: input.idempotency_key ?? null,
          authorizedBy: actor.userId,
          createdBy: actor.userId,
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new AppError("This adjustment was already submitted.", 409);
        }
        throw err;
      }

      const totals = await recalculateRunInTransaction(client, run, actor.userId);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "payroll_adjustment.created",
          entityType: "payroll_adjustment",
          entityId: adjustment.id,
          newValues: { ...adjustment, run_totals: totals },
        },
        client,
      );
      adjustmentId = adjustment.id;
    });

    const detail = await getRunDetailOrThrow(runId);
    const adjustment = detail.adjustments.find((a) => a.id === adjustmentId) ?? null;
    return { adjustment, duplicate, ...detail };
  },

  async deleteAdjustment(runId: string, adjustmentId: string, actor: Actor) {
    await withTransaction(async (client) => {
      const run = await HrmPayrollModel.findRunForUpdate(client, runId);
      if (!run || run.archived_at) throw new AppError("Payroll run not found.", 404);
      if (run.status !== "calculated") {
        throw new AppError(
          "Adjustments can only be removed while the payroll run is in calculated status.",
          409,
        );
      }
      const existing = (await HrmPayrollModel.listAdjustments(runId, client)).find(
        (a) => a.id === adjustmentId,
      );
      if (!existing) throw new AppError("Payroll adjustment not found.", 404);
      await HrmPayrollModel.deleteAdjustment(client, runId, adjustmentId);
      const totals = await recalculateRunInTransaction(client, run, actor.userId);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "payroll_adjustment.deleted",
          entityType: "payroll_adjustment",
          entityId: adjustmentId,
          oldValues: existing,
          newValues: { run_totals: totals },
        },
        client,
      );
    });
    return getRunDetailOrThrow(runId);
  },

  /* ------------------------------- Payouts ------------------------------ */
  async listPayouts(filters: {
    payroll_run_id?: string;
    employee_id?: string;
    status?: string;
    provider?: string;
    payment_status?: string;
    page: number;
    limit: number;
  }) {
    return HrmPayrollModel.listPayouts({
      runId: filters.payroll_run_id,
      employeeId: filters.employee_id,
      status: filters.status,
      provider: filters.provider,
      paymentStatus: filters.payment_status,
      page: filters.page,
      limit: filters.limit,
    });
  },

  async getPayoutDetail(id: string) {
    return getPayoutDetailOrThrow(id);
  },

  async createPayout(input: CreatePayoutInput, actor: Actor) {
    if (!isPayoutProviderCode(input.provider)) {
      throw new AppError("Unsupported payout provider. Use Stripe or Cash.", 400);
    }
    const providerCode = input.provider;
    if (providerCode === "stripe" && !(await resolveStripeSecretKey())) {
      throw new AppError(
        "Stripe is not configured. Add a Stripe secret key in payment settings before using Stripe Checkout.",
        400,
      );
    }

    let payoutId = "";
    let duplicate = false;
    let cashToken: string | null = null;
    let employeeEmail = "";
    let employeeName = "";
    const idempotencyKey =
      input.idempotency_key?.trim() || `payout:${input.payroll_item_id}:${crypto.randomUUID()}`;

    await withTransaction(async (client) => {
      const itemResult = await client.query<
        PayrollItemRecord & {
          run_status: PayrollRunRecord["status"];
          run_archived_at: string | null;
          period_month: number;
          period_year: number;
        }
      >(
        `SELECT pi.*, r.status AS run_status, r.archived_at AS run_archived_at,
                r.period_month, r.period_year
         FROM payroll_items pi
         JOIN payroll_runs r ON r.id = pi.payroll_run_id
         WHERE pi.id = $1
         FOR UPDATE OF pi, r`,
        [input.payroll_item_id],
      );
      const item = itemResult.rows[0];
      if (!item) throw new AppError("Payroll item not found.", 404);
      if (item.run_archived_at) {
        throw new AppError("Payroll run has been archived and cannot accept new payouts.", 409);
      }

      const existingByKey = await HrmPayrollModel.findPayoutByIdempotencyKey(
        idempotencyKey,
        client,
      );
      if (existingByKey) {
        if (existingByKey.payroll_item_id !== item.id) {
          throw new AppError("This idempotency key was already used for another payout.", 409);
        }
        payoutId = existingByKey.id;
        duplicate = true;
        return;
      }

      if (item.run_status !== "approved") {
        throw new AppError("Payouts can only be created for an approved payroll run.", 409);
      }
      if (item.status !== "approved") {
        throw new AppError(
          item.status === "paid"
            ? "This payroll item has already been paid."
            : `This payroll item cannot be paid while its status is '${item.status}'.`,
          409,
        );
      }
      const amount = Number(item.net_pay);
      if (!(amount > 0)) {
        throw new AppError("Payroll items with zero or negative net pay do not require a payout.", 400);
      }

      const existingPayout = await HrmPayrollModel.findPayoutByItemId(item.id, client);
      if (existingPayout && (existingPayout.status === "pending" || existingPayout.status === "paid")) {
        throw new AppError(
          existingPayout.status === "paid"
            ? "This payroll item has already been paid."
            : "A payout is already pending for this payroll item.",
          409,
        );
      }

      const employeeRes = await client.query<{
        user_id: string;
        email: string;
        full_name: string;
      }>(
        `SELECT u.id AS user_id, u.email, u.full_name
         FROM employees e JOIN users u ON u.id = e.user_id
         WHERE e.id = $1 LIMIT 1`,
        [item.employee_id],
      );
      const employeeRow = employeeRes.rows[0];
      employeeEmail = employeeRow?.email ?? "";
      employeeName = item.employee_name || employeeRow?.full_name || "Employee";
      if (providerCode === "cash" && !employeeEmail) {
        throw new AppError("Employee has no email address for cash payout confirmation.", 400);
      }

      let payout: PayrollPayoutRecord;
      try {
        payout = await HrmPayrollModel.createPayout(client, {
          payrollItemId: item.id,
          runId: item.payroll_run_id,
          employeeId: item.employee_id,
          amount,
          currency: item.currency,
          provider: providerCode,
          idempotencyKey,
          paymentMethod: providerCode === "stripe" ? "stripe" : "cash",
          paymentStatus: "pending",
          destinationMasked: input.destination_masked ?? null,
          note: input.note ?? null,
          requestedBy: actor.userId,
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new AppError("A payout for this payroll item was already created.", 409);
        }
        throw err;
      }
      payoutId = payout.id;

      let tokenExpiresAt: string | null = null;
      if (providerCode === "cash") {
        if (!employeeRow?.user_id) {
          throw new AppError("Employee account was not found for cash payout confirmation.", 404);
        }
        const tokenPack = makePayoutToken();
        cashToken = tokenPack.token;
        tokenExpiresAt = tokenPack.expiresAt;
        await HrmPayrollModel.insertPayoutToken(client, {
          payoutId: payout.id,
          employeeId: item.employee_id,
          userId: employeeRow.user_id,
          email: employeeEmail,
          tokenHash: tokenPack.hash,
          expiresAt: tokenPack.expiresAt,
        });
      }

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "payroll_payout.created",
          entityType: "payroll_payout",
          entityId: payout.id,
          newValues: {
            payroll_item_id: payout.payroll_item_id,
            amount: payout.amount,
            currency: payout.currency,
            provider: payout.provider,
            status: payout.status,
            payment_status: payout.payment_status,
            ...(providerCode === "cash" ? { confirmation_expires_at: tokenExpiresAt } : {}),
          },
          metadata:
            providerCode === "cash"
              ? {
                  verification_method: "employee_confirmation",
                  gateway_verified: false,
                  confirmation_email: employeeEmail,
                }
              : { verification_method: "stripe_checkout", gateway_verified: true },
        },
        client,
      );
    });

    if (duplicate) {
      return { ...(await getPayoutDetailOrThrow(payoutId)), duplicate: true };
    }

    if (providerCode === "cash") {
      const detail = await getPayoutDetailOrThrow(payoutId);
      const link = `/payouts/confirm?token=${encodeURIComponent(cashToken ?? "")}`;
      const periodLabel = `${MONTH_NAMES[detail.payout.period_month - 1]} ${detail.payout.period_year}`;
      const amountLabel = `${detail.payout.currency} ${Number(detail.payout.amount).toFixed(2)}`;
      void sendHrmEmail({
        to: employeeEmail,
        fullName: employeeName,
        subject: "VESTRA cash payout confirmation requested",
        heading: "Confirm your cash payout",
        lines: [
          `A cash salary payout of ${amountLabel} for ${periodLabel} has been recorded for you.`,
          "Open the secure link below, review the payout details, then choose Make Payment to confirm you received the cash or Cancel if you did not.",
          "Confirming records your confirmation that cash was received. It is not a gateway-verified money transfer.",
          `This single-use link expires in ${env.HRM_PAYOUT_TOKEN_TTL_HOURS} hours.`,
        ],
        actionUrl: frontendUrl(link),
        actionLabel: "Review cash payout",
        footerNote:
          "If you were not expecting this payout, open the link and choose Cancel. Never share this link with anyone.",
      }).catch((err) => {
        console.error(
          "Failed to send cash payout confirmation email:",
          err instanceof Error ? err.message : "unknown error",
        );
      });
      return { ...detail, duplicate: false };
    }

    // Stripe: create a real Checkout Session and only store its ID/URL here.
    // Payment is not considered complete until Stripe confirms it via webhook
    // or backend session verification.
    const detailBefore = await getPayoutDetailOrThrow(payoutId);
    let sessionResult;
    try {
      sessionResult = await createPayoutStripeCheckoutSession({
        payoutId,
        amount: Number(detailBefore.payout.amount),
        currency: detailBefore.payout.currency,
        productName: `Salary payout — ${MONTH_NAMES[detailBefore.payout.period_month - 1]} ${detailBefore.payout.period_year} — ${detailBefore.payout.employee_name}`,
        successUrl: stripePayoutSuccessUrl(payoutId, frontendBaseUrl()),
        cancelUrl: stripePayoutCancelUrl(payoutId, frontendBaseUrl()),
        customerEmail: detailBefore.payout.employee_email || null,
        idempotencyKey: `checkout:${idempotencyKey}`,
        metadata: {
          payroll_item_id: detailBefore.payout.payroll_item_id,
          payroll_run_id: detailBefore.payout.payroll_run_id,
          employee_id: detailBefore.payout.employee_id,
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Stripe Checkout Session failed.";
      await markPendingPayoutFailedAfterStripeError(detailBefore.payout, message, actor);
      throw new AppError(`Stripe Checkout Session could not be created: ${message}`, 502);
    }

    await withTransaction(async (client) => {
      const attached = await HrmPayrollModel.attachStripeCheckoutSession(client, payoutId, {
        sessionId: sessionResult.sessionId,
        checkoutUrl: sessionResult.checkoutUrl,
        paymentIntentId: sessionResult.paymentIntentId,
        stripePaymentStatus: sessionResult.stripePaymentStatus,
        paymentStatus: "pending",
      });
      if (!attached) {
        throw new AppError("Stripe Checkout Session could not be attached to the payout.", 409);
      }
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "payroll_payout.stripe_checkout_created",
          entityType: "payroll_payout",
          entityId: payoutId,
          newValues: {
            stripe_checkout_session_id: sessionResult.sessionId,
            stripe_payment_intent_id: sessionResult.paymentIntentId,
            stripe_payment_status: sessionResult.stripePaymentStatus,
            payment_status: "pending",
            checkout_url_created: true,
          },
          metadata: { provider: "stripe", gateway_verified: false },
        },
        client,
      );
    });

    return { ...(await getPayoutDetailOrThrow(payoutId)), duplicate: false };
  },

  /**
   * Verify a Stripe Checkout Session directly with Stripe (never trusts the
   * browser redirect/success URL) and sync the payout state.
   */
  async verifyStripePayout(id: string, actor?: Actor) {
    const payout = await HrmPayrollModel.findPayoutById(id);
    if (!payout || payout.archived_at) throw new AppError("Payout not found.", 404);
    if (payout.provider !== "stripe") {
      throw new AppError("Only Stripe payouts can be verified with Stripe.", 400);
    }
    if (payout.status === "paid") {
      return getPayoutDetailOrThrow(id);
    }
    if (!payout.stripe_checkout_session_id) {
      throw new AppError("No Stripe Checkout Session is attached to this payout.", 400);
    }

    let session: Stripe.Checkout.Session;
    try {
      session = await retrievePayoutStripeSession(payout.stripe_checkout_session_id);
    } catch (err) {
      const message = err instanceof Error ? err.message : "unknown error";
      throw new AppError(`Failed to retrieve Stripe Checkout Session: ${message}`, 502);
    }
    const belongsToPayout =
      session.id === payout.stripe_checkout_session_id &&
      (session.metadata?.payout_id === payout.id || session.client_reference_id === payout.id);
    if (!belongsToPayout) {
      throw new AppError("Stripe Checkout Session does not belong to this payout.", 400);
    }
    const paymentIntentId =
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id ?? null;

    if (session.payment_status === "paid") {
      const result = await finalizeStripePayoutPaid(payout.id, {
        sessionId: session.id,
        paymentIntentId,
        stripePaymentStatus: session.payment_status,
        paidAt: new Date().toISOString(),
        actorUserId: actor?.userId ?? null,
        actorEmail: actor?.email ?? null,
        source: "backend_verify",
      });
      if (result.changed) {
        const detail = await getPayoutDetailOrThrow(payout.id);
        await notifyPayoutPaid(detail);
      }
    } else if (session.status === "expired") {
      await markStripePayoutInactive(payout.id, {
        status: "cancelled",
        stripePaymentStatus: session.payment_status || "expired",
        failureReason: "Stripe Checkout Session expired.",
        note: "Stripe Checkout Session expired before payment completed.",
        source: "backend_verify",
      });
    } else {
      await withTransaction(async (client) => {
        await HrmPayrollModel.updateStripePayoutStatus(client, payout.id, {
          sessionId: session.id,
          paymentIntentId,
          stripePaymentStatus: session.payment_status ?? null,
          paymentStatus: "pending",
        });
      });
    }
    return getPayoutDetailOrThrow(payout.id);
  },

  /**
   * Handle Stripe webhook events related to HRM payroll payouts. Returns true
   * when the event belonged to a payout and was handled (or intentionally
   * ignored) so the storefront payment handler can skip it.
   */
  async handleStripeEvent(event: Stripe.Event): Promise<boolean> {
    let payout: PayrollPayoutRecord | null = null;
    if (event.type.startsWith("checkout.session.")) {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.id) {
        payout = await HrmPayrollModel.findPayoutBySessionId(session.id);
      }
      const payoutId = session.metadata?.payout_id || session.client_reference_id;
      if (!payout && isUuid(payoutId)) {
        const found = await HrmPayrollModel.findPayoutById(payoutId);
        if (found?.provider === "stripe") payout = found;
      }
    } else if (event.type.startsWith("payment_intent.")) {
      const intent = event.data.object as Stripe.PaymentIntent;
      const payoutId = intent.metadata?.payout_id;
      if (isUuid(payoutId)) {
        const found = await HrmPayrollModel.findPayoutById(payoutId);
        if (found?.provider === "stripe") payout = found;
      }
      if (!payout && intent.id) {
        const found = await HrmPayrollModel.findPayoutByPaymentIntentId(intent.id);
        if (found?.provider === "stripe") payout = found;
      }
    } else {
      return false;
    }
    if (!payout) return false;

    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        const session = event.data.object as Stripe.Checkout.Session;
        const paymentIntentId =
          typeof session.payment_intent === "string"
            ? session.payment_intent
            : session.payment_intent?.id ?? null;
        const isPaid =
          session.payment_status === "paid" ||
          event.type === "checkout.session.async_payment_succeeded";
        if (isPaid) {
          const result = await finalizeStripePayoutPaid(payout.id, {
            sessionId: session.id,
            paymentIntentId,
            stripePaymentStatus: session.payment_status ?? "paid",
            actorEmail: "stripe-webhook",
            source: "stripe_webhook",
          });
          if (result.changed) {
            try {
              const detail = await getPayoutDetailOrThrow(payout.id);
              await notifyPayoutPaid(detail);
            } catch (err) {
              console.error("Failed to notify employee about paid payout:", err);
            }
          }
        } else {
          await withTransaction(async (client) => {
            await HrmPayrollModel.updateStripePayoutStatus(client, payout.id, {
              sessionId: session.id,
              paymentIntentId,
              stripePaymentStatus: session.payment_status ?? "unpaid",
              paymentStatus: "pending",
            });
          });
        }
        return true;
      }
      case "checkout.session.async_payment_failed": {
        const session = event.data.object as Stripe.Checkout.Session;
        await markStripePayoutInactive(payout.id, {
          status: "failed",
          stripePaymentStatus: session.payment_status ?? "failed",
          failureReason: "Stripe asynchronous payment failed.",
          note: "Stripe reported the Checkout payment as failed.",
          source: "stripe_webhook",
        });
        return true;
      }
      case "checkout.session.expired": {
        const session = event.data.object as Stripe.Checkout.Session;
        await markStripePayoutInactive(payout.id, {
          status: "cancelled",
          stripePaymentStatus: session.payment_status || "expired",
          failureReason: "Stripe Checkout Session expired.",
          note: "Stripe Checkout Session expired before payment completed.",
          source: "stripe_webhook",
        });
        return true;
      }
      case "payment_intent.succeeded": {
        const intent = event.data.object as Stripe.PaymentIntent;
        const result = await finalizeStripePayoutPaid(payout.id, {
          paymentIntentId: intent.id,
          stripePaymentStatus: "paid",
          actorEmail: "stripe-webhook",
          source: "stripe_webhook",
        });
        if (result.changed) {
          try {
            const detail = await getPayoutDetailOrThrow(payout.id);
            await notifyPayoutPaid(detail);
          } catch (err) {
            console.error("Failed to notify employee about paid payout:", err);
          }
        }
        return true;
      }
      case "payment_intent.payment_failed": {
        const intent = event.data.object as Stripe.PaymentIntent;
        await markStripePayoutInactive(payout.id, {
          status: "failed",
          stripePaymentStatus: "failed",
          failureReason: intent.last_payment_error?.message ?? "Stripe payment failed.",
          note: "Stripe reported the payment as failed.",
          source: "stripe_webhook",
        });
        return true;
      }
      case "payment_intent.canceled": {
        await markStripePayoutInactive(payout.id, {
          status: "cancelled",
          stripePaymentStatus: "canceled",
          failureReason: "Stripe PaymentIntent was cancelled.",
          note: "Stripe PaymentIntent was cancelled.",
          source: "stripe_webhook",
        });
        return true;
      }
      default:
        return true;
    }
  },

  async cancelPayout(id: string, note: string | undefined, actor: Actor) {
    const pre = await HrmPayrollModel.findPayoutById(id);
    if (!pre || pre.archived_at) throw new AppError("Payout not found.", 404);
    if (pre.status === "paid") {
      throw new AppError("Paid payouts cannot be cancelled.", 409);
    }
    if (pre.status !== "pending") {
      throw new AppError("Only pending payouts can be cancelled.", 409);
    }

    if (pre.provider === "stripe" && pre.stripe_checkout_session_id) {
      let session: Stripe.Checkout.Session | null = null;
      try {
        session = await expirePayoutStripeSession(pre.stripe_checkout_session_id);
      } catch (err) {
        try {
          session = await retrievePayoutStripeSession(pre.stripe_checkout_session_id);
        } catch {
          session = null;
        }
        if (session?.payment_status === "paid") {
          const result = await finalizeStripePayoutPaid(pre.id, {
            sessionId: pre.stripe_checkout_session_id,
            paymentIntentId:
              typeof session.payment_intent === "string"
                ? session.payment_intent
                : session.payment_intent?.id ?? null,
            stripePaymentStatus: session.payment_status,
            actorUserId: actor.userId,
            actorEmail: actor.email,
            source: "cancel_preflight",
          });
          if (result.changed) {
            const detail = await getPayoutDetailOrThrow(pre.id);
            await notifyPayoutPaid(detail);
          }
          throw new AppError(
            "Stripe payment has already completed; the payout was marked paid and cannot be cancelled.",
            409,
          );
        }
        if (session?.status !== "expired") {
          throw new AppError(
            err instanceof Error
              ? `Unable to expire Stripe Checkout Session: ${err.message}`
              : "Unable to expire Stripe Checkout Session.",
            502,
          );
        }
      }
      if (session?.payment_status === "paid") {
        const result = await finalizeStripePayoutPaid(pre.id, {
          sessionId: pre.stripe_checkout_session_id,
          paymentIntentId:
            typeof session.payment_intent === "string"
              ? session.payment_intent
              : session.payment_intent?.id ?? null,
          stripePaymentStatus: session.payment_status,
          actorUserId: actor.userId,
          actorEmail: actor.email,
          source: "cancel_preflight",
        });
        if (result.changed) {
          const detail = await getPayoutDetailOrThrow(pre.id);
          await notifyPayoutPaid(detail);
        }
        throw new AppError(
          "Stripe payment has already completed; the payout was marked paid and cannot be cancelled.",
          409,
        );
      }
    }

    await withTransaction(async (client) => {
      const payout = await HrmPayrollModel.findPayoutForUpdate(client, id);
      if (!payout || payout.archived_at) throw new AppError("Payout not found.", 404);
      if (payout.status === "paid") {
        throw new AppError("Paid payouts cannot be cancelled.", 409);
      }
      if (payout.status !== "pending") {
        throw new AppError("Only pending payouts can be cancelled.", 409);
      }
      await HrmPayrollModel.revokePayoutTokens(client, payout.id);
      const cancelled = await HrmPayrollModel.cancelPayout(
        client,
        payout.id,
        actor.userId,
        note?.trim() || null,
      );
      if (!cancelled) throw new AppError("Payout could not be cancelled.", 409);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "payroll_payout.cancelled",
          entityType: "payroll_payout",
          entityId: payout.id,
          oldValues: { status: payout.status, payment_status: payout.payment_status },
          newValues: {
            status: cancelled.status,
            payment_status: cancelled.payment_status,
            note: cancelled.note,
            cancelled_at: cancelled.cancelled_at,
          },
          metadata: { provider: payout.provider },
        },
        client,
      );
    });
    return getPayoutDetailOrThrow(id);
  },

  /**
   * Admin-only removal of an individual payout.
   * - Paid payout / ledger entries: archive it so the completed payment remains
   *   available for audit while disappearing from active lists.
   * - Pending stripe payout: expire its Checkout Session first (if payment
   *   already completed, mark it paid and refuse deletion).
   * - Pending cash payout: revoke confirmation tokens.
   * - Non-completed payout with no ledger: hard-delete safely.
   */
  async deletePayout(id: string, actor: Actor) {
    const pre = await HrmPayrollModel.findPayoutById(id);
    if (!pre) throw new AppError("Payout not found.", 404);
    if (pre.archived_at) {
      throw new AppError("Payout has already been deleted/archived.", 409);
    }
    if (pre.status === "pending" && pre.provider === "stripe" && pre.stripe_checkout_session_id) {
      let session: Stripe.Checkout.Session | null = null;
      try {
        session = await expirePayoutStripeSession(pre.stripe_checkout_session_id);
      } catch (err) {
        try {
          session = await retrievePayoutStripeSession(pre.stripe_checkout_session_id);
        } catch {
          session = null;
        }
        if (session?.payment_status === "paid") {
          const result = await finalizeStripePayoutPaid(pre.id, {
            sessionId: pre.stripe_checkout_session_id,
            paymentIntentId:
              typeof session.payment_intent === "string"
                ? session.payment_intent
                : session.payment_intent?.id ?? null,
            stripePaymentStatus: session.payment_status,
            actorUserId: actor.userId,
            actorEmail: actor.email,
            source: "delete_preflight",
          });
          if (result.changed) {
            const detail = await getPayoutDetailOrThrow(pre.id);
            await notifyPayoutPaid(detail);
          }
          throw new AppError(
            "Stripe payment has already completed; the payout was marked paid and preserved for audit.",
            409,
          );
        }
        if (session?.status !== "expired") {
          throw new AppError(
            err instanceof Error
              ? `Unable to expire Stripe Checkout Session: ${err.message}`
              : "Unable to expire Stripe Checkout Session.",
            409,
          );
        }
      }
      if (session?.payment_status === "paid") {
        const result = await finalizeStripePayoutPaid(pre.id, {
          sessionId: pre.stripe_checkout_session_id,
          paymentIntentId:
            typeof session.payment_intent === "string"
              ? session.payment_intent
              : session.payment_intent?.id ?? null,
          stripePaymentStatus: session.payment_status,
          actorUserId: actor.userId,
          actorEmail: actor.email,
          source: "delete_preflight",
        });
        if (result.changed) {
          const detail = await getPayoutDetailOrThrow(pre.id);
          await notifyPayoutPaid(detail);
        }
        throw new AppError(
          "Stripe payment has already completed; the payout was marked paid and preserved for audit.",
          409,
        );
      }
    }
    return withTransaction(async (client) => {
      const payout = await HrmPayrollModel.findPayoutForUpdate(client, id);
      if (!payout) throw new AppError("Payout not found.", 404);
      if (payout.archived_at) {
        throw new AppError("Payout has already been deleted/archived.", 409);
      }
      const ledgerRes = await client.query<Record<string, unknown>>(
        "SELECT * FROM payout_ledger_entries WHERE payout_id = $1 ORDER BY id ASC FOR UPDATE",
        [id],
      );
      const ledger = ledgerRes.rows;
      const hasCompletedPayment = payout.status === "paid" || ledger.length > 0;

      if (hasCompletedPayment) {
        const archived = await HrmPayrollModel.archivePayout(client, id, actor.userId);
        await HrmAuditService.record(
          {
            ...actorAudit(actor),
            action: "payroll_payout.archived",
            entityType: "payroll_payout",
            entityId: id,
            oldValues: payout,
            newValues: archived,
            metadata: {
              reason: "Completed payment preserved for audit trail",
              ledger_entries_preserved: ledger.length,
              provider_reference: payout.provider_reference,
              amount: payout.amount,
              currency: payout.currency,
            },
          },
          client,
        );
        return {
          id,
          mode: "archived" as const,
          ledger_entries_preserved: ledger.length,
          amount: payout.amount,
          currency: payout.currency,
        };
      }

      if (payout.status === "pending") {
        if (payout.provider === "cash") {
          await HrmPayrollModel.revokePayoutTokens(client, payout.id);
        }
      }

      await client.query("DELETE FROM payout_ledger_entries WHERE payout_id = $1", [id]);
      const deleted = await HrmPayrollModel.deletePayout(client, id);
      if (!deleted) throw new AppError("Payout could not be deleted.", 409);

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "payroll_payout.deleted",
          entityType: "payroll_payout",
          entityId: id,
          oldValues: payout,
          metadata: {
            payroll_item_id: payout.payroll_item_id,
            payroll_run_id: payout.payroll_run_id,
            amount: payout.amount,
            status: payout.status,
          },
        },
        client,
      );
      return { id, mode: "deleted" as const };
    });
  },

  /* --------------------- Cash payout confirmation links ------------------ */

  async previewPayoutToken(token: string, userId: string) {
    const tokenRow = await HrmPayrollModel.findPayoutTokenByHash(hashToken(token));
    if (!tokenRow) throw new AppError("This payout confirmation link is invalid.", 404);
    const detail = await loadPendingCashPayoutForToken(tokenRow, userId);
    return {
      payout: {
        id: detail.id,
        amount: detail.amount,
        currency: detail.currency,
        provider: detail.provider,
        status: detail.status,
        payment_status: detail.payment_status,
        payment_method: detail.payment_method,
        employee_name: detail.employee_name,
        employee_email: detail.employee_email,
        period_month: detail.period_month,
        period_year: detail.period_year,
        payroll_item_net_pay: detail.payroll_item_net_pay,
        provider_reference: detail.provider_reference,
        transaction_reference: detail.transaction_reference,
        note: detail.note,
        created_at: detail.created_at,
        paid_at: detail.paid_at,
        confirmed_at: detail.confirmed_at,
        cancelled_at: detail.cancelled_at,
      },
      expires_at: tokenRow.expires_at,
      token_context: {
        recipient_email: tokenRow.email,
        expires_at: tokenRow.expires_at,
        can_confirm: true,
        can_cancel: true,
      },
      notice:
        "Confirming records that you received this cash payout. This is an employee confirmation, not a gateway-verified money transfer.",
    };
  },

  async confirmPayoutToken(token: string, actor: Actor) {
    const tokenHash = hashToken(token);
    let payoutId = "";
    await withTransaction(async (client) => {
      const tokenRow = await HrmPayrollModel.findPayoutTokenForUpdate(client, tokenHash);
      if (!tokenRow) throw new AppError("This payout confirmation link is invalid.", 404);
      if (tokenRow.user_id !== actor.userId) {
        throw new AppError("This payout confirmation link belongs to a different account.", 403);
      }
      throwIfPayoutTokenUnusable(tokenRow);
      const payout = await HrmPayrollModel.findPayoutForUpdate(client, tokenRow.payout_id);
      if (!payout || payout.archived_at) throw new AppError("Payout not found.", 404);
      if (payout.provider !== "cash") {
        throw new AppError("This link is not a cash payout confirmation link.", 400);
      }
      if (payout.status !== "pending" || payout.payment_status !== "pending") {
        throw new AppError("This payout is no longer awaiting confirmation.", 409);
      }
      const usedToken = await HrmPayrollModel.markPayoutTokenConfirmed(client, tokenRow.id);
      if (!usedToken) {
        throw new AppError(
          "This payout confirmation link has already been used or is no longer valid.",
          410,
        );
      }
      const now = new Date().toISOString();
      const reference = `cash-confirmed:${payout.id}`;
      const updated = await HrmPayrollModel.recordPayoutPaid(client, payout.id, {
        providerReference: reference,
        transactionReference: reference,
        paymentMethod: "cash",
        paymentStatus: "employee_confirmed",
        note: [
          payout.note,
          "Employee confirmed cash receipt via secure confirmation link. Employee-confirmed cash payout — not gateway-verified.",
        ]
          .filter(Boolean)
          .join("\n"),
        paidAt: now,
        confirmedAt: now,
        confirmedByUserId: actor.userId,
        destinationMasked: payout.destination_masked,
      });
      if (!updated) throw new AppError("Payout could not be confirmed.", 409);
      await HrmPayrollModel.markItemPaid(client, updated.payroll_item_id);
      await HrmPayrollModel.tryMarkRunPaid(client, updated.payroll_run_id);
      const ledgerGroup = await insertPayoutLedger(
        client,
        updated,
        "Cash payout confirmed by employee (employee confirmation — not gateway-verified)",
        actor.userId,
      );
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "payroll_payout.cash_confirmed",
          entityType: "payroll_payout",
          entityId: payout.id,
          oldValues: { status: payout.status, payment_status: payout.payment_status },
          newValues: {
            status: updated.status,
            payment_status: updated.payment_status,
            provider_reference: updated.provider_reference,
            confirmed_at: updated.confirmed_at,
            confirmed_by_user_id: updated.confirmed_by_user_id,
            paid_at: updated.paid_at,
            ledger_group: ledgerGroup,
          },
          metadata: {
            provider: "cash",
            verification_method: "employee_confirmation",
            gateway_verified: false,
            note: "Employee confirmed receipt of cash; the system did not execute or verify a money transfer.",
          },
        },
        client,
      );
      payoutId = payout.id;
    });
    return getPayoutDetailOrThrow(payoutId);
  },

  async cancelPayoutToken(token: string, actor: Actor) {
    const tokenHash = hashToken(token);
    let payoutId = "";
    await withTransaction(async (client) => {
      const tokenRow = await HrmPayrollModel.findPayoutTokenForUpdate(client, tokenHash);
      if (!tokenRow) throw new AppError("This payout confirmation link is invalid.", 404);
      if (tokenRow.user_id !== actor.userId) {
        throw new AppError("This payout confirmation link belongs to a different account.", 403);
      }
      throwIfPayoutTokenUnusable(tokenRow);
      const payout = await HrmPayrollModel.findPayoutForUpdate(client, tokenRow.payout_id);
      if (!payout || payout.archived_at) throw new AppError("Payout not found.", 404);
      if (payout.provider !== "cash") {
        throw new AppError("This link is not a cash payout confirmation link.", 400);
      }
      if (payout.status !== "pending" || payout.payment_status !== "pending") {
        throw new AppError("This payout is no longer awaiting confirmation.", 409);
      }
      const cancelledToken = await HrmPayrollModel.markPayoutTokenCancelled(client, tokenRow.id);
      if (!cancelledToken) {
        throw new AppError("This payout confirmation link is no longer valid.", 410);
      }
      const cancelled = await HrmPayrollModel.cancelPayout(
        client,
        payout.id,
        actor.userId,
        [payout.note, "Cancelled by employee via confirmation link. No payment was made."]
          .filter(Boolean)
          .join("\n"),
      );
      if (!cancelled) throw new AppError("Payout could not be cancelled.", 409);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "payroll_payout.cash_cancelled",
          entityType: "payroll_payout",
          entityId: payout.id,
          oldValues: { status: payout.status, payment_status: payout.payment_status },
          newValues: {
            status: cancelled.status,
            payment_status: cancelled.payment_status,
            cancelled_at: cancelled.cancelled_at,
            note: cancelled.note,
          },
          metadata: { provider: "cash", cancelled_by: "employee" },
        },
        client,
      );
      payoutId = payout.id;
    });
    return getPayoutDetailOrThrow(payoutId);
  },

  /* --------------------------- Employee payslips ------------------------- */
  async listEmployeePayslips(employeeId: string) {
    return HrmPayrollModel.listEmployeePayslips(employeeId);
  },

  async getEmployeePayslip(employeeId: string, itemId: string) {
    const payslip = await HrmPayrollModel.findPayslipForEmployee(itemId, employeeId);
    if (!payslip) throw new AppError("Payslip not found.", 404);
    return payslip;
  },

  /** Small helper used by dashboard metrics. */
  async listPoliciesWithClient(client?: PoolClient) {
    if (!client) return HrmPayrollModel.listPolicies();
    const { rows } = await client.query<PayrollPolicyRecord>(
      "SELECT * FROM payroll_policies ORDER BY version DESC",
    );
    return rows;
  },
};

// Re-export to keep internal query import used for future dashboard helpers.
export const payrollServiceHealth = async (): Promise<number> => {
  const { rows } = await query<{ count: string }>("SELECT COUNT(*)::text AS count FROM payroll_runs");
  return Number(rows[0]?.count ?? 0);
};
