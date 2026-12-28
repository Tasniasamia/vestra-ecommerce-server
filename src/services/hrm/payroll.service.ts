import crypto from "crypto";
import type { PoolClient } from "pg";
import { query, withTransaction } from "../../config/db";
import { HrmEmployeeModel } from "../../models/hrm/employee.model";
import {
  HrmPayrollModel,
  type PayrollItemRecord,
  type PayrollPayoutRecord,
  type PayrollPolicyRecord,
  type PayrollRunRecord,
} from "../../models/hrm/payroll.model";
import { HrmWorkforceModel } from "../../models/hrm/workforce.model";
import type { HrmEmployeeRecord } from "../../types";
import { resolveScheduleCalendar } from "./schedule-resolver";
import type {
  CreatePayrollAdjustmentInput,
  CreatePayrollPolicyInput,
  CreatePayrollRunInput,
  CreatePayoutInput,
  SettlePayoutInput,
} from "../../validators/hrm.validator";
import { AppError } from "../../utils/AppError";
import { monthRange } from "../../utils/hrm-date";
import { HrmAuditService } from "./audit.service";
import { getPayoutProvider, listPayoutProviders } from "./payout-provider";
import {
  calculatePayrollItem,
  type PayrollAdjustmentSnapshot,
  type PayrollEmployeeSnapshot,
  type PayrollPolicyValues,
} from "./payroll-calculator";
import { isUniqueViolation, round2 } from "./helpers";
import { HrmNotificationService } from "./notification.service";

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
      schedule_start_time: emp.schedule_start_time ?? null,
      schedule_end_time: emp.schedule_end_time ?? null,
      schedule_break_minutes: emp.schedule_break_minutes ?? null,
      schedule_crosses_midnight: emp.schedule_crosses_midnight ?? null,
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
  await HrmNotificationService.notifyUser({
    userId: detail.payout.employee_user_id,
    type: "hrm_payout_paid",
    title: "Salary payout recorded",
    body: `Your salary payout of ${detail.payout.currency} ${Number(detail.payout.amount).toFixed(2)} for ${MONTH_NAMES[detail.payout.period_month - 1]} ${detail.payout.period_year} has been marked as paid.`,
    link: "/employee/payslips",
    email: true,
    emailSubject: "VESTRA salary payout completed",
    emailLines: [
      `Period: ${MONTH_NAMES[detail.payout.period_month - 1]} ${detail.payout.period_year}`,
      `Amount: ${detail.payout.currency} ${Number(detail.payout.amount).toFixed(2)}`,
      `Payment method: ${detail.payout.payment_method ?? "—"}`,
      `Reference: ${detail.payout.provider_reference ?? "—"}`,
    ],
    emailActionUrl: "/employee/payslips",
    emailActionLabel: "View payslips",
  });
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
        for (const pending of pendingPayouts) {
          const provider = getPayoutProvider(pending.provider);
          try {
            await provider.cancelPayout({
              payoutId: pending.id,
              reason: `Payroll run ${run.period_year}-${String(run.period_month).padStart(2, "0")} archived by admin`,
            });
          } catch (err) {
            throw new AppError(
              err instanceof Error
                ? err.message
                : "Pending payout could not be cancelled with the payment provider.",
              409,
            );
          }
          await client.query(
            `UPDATE payroll_payouts
             SET status = 'cancelled', approved_by = $2,
                 note = COALESCE(NULLIF(note, ''), 'Cancelled because payroll run was archived'),
                 updated_at = NOW()
             WHERE id = $1 AND status = 'pending'`,
            [pending.id, actor.userId],
          );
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
    page: number;
    limit: number;
  }) {
    return HrmPayrollModel.listPayouts({
      runId: filters.payroll_run_id,
      employeeId: filters.employee_id,
      status: filters.status,
      page: filters.page,
      limit: filters.limit,
    });
  },

  async getPayoutDetail(id: string) {
    return getPayoutDetailOrThrow(id);
  },

  async createPayout(input: CreatePayoutInput, actor: Actor) {
    let payoutId = "";
    let duplicate = false;
    let autoSettled = false;
    const idempotencyKey =
      input.idempotency_key?.trim() || `payout:${input.payroll_item_id}:${crypto.randomUUID()}`;

    await withTransaction(async (client) => {
      const itemResult = await client.query<
        PayrollItemRecord & {
          run_status: PayrollRunRecord["status"];
          run_archived_at: string | null;
        }
      >(
        `SELECT pi.*, r.status AS run_status, r.archived_at AS run_archived_at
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

      const existingByKey = await HrmPayrollModel.findPayoutByIdempotencyKey(idempotencyKey, client);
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

      const providerCode = input.provider ?? "manual";
      let provider;
      try {
        provider = getPayoutProvider(providerCode);
      } catch (err) {
        throw new AppError(err instanceof Error ? err.message : "Unsupported payout provider.", 400);
      }
      if (!(await provider.isConfigured())) {
        throw new AppError(
          `${provider.displayName} is not configured. Configure it before creating this payout.`,
          400,
        );
      }

      let created;
      try {
        created = await provider.createPayout({
          payoutId: "",
          idempotencyKey,
          amount,
          currency: item.currency,
          employeeName: item.employee_name,
          destinationMasked: input.destination_masked ?? null,
          destinationAccountId: input.stripe_account_id ?? null,
          note: input.note ?? null,
        });
      } catch (err) {
        throw new AppError(
          err instanceof Error ? err.message : "Payout provider request failed.",
          400,
        );
      }

      let payout;
      try {
        payout = await HrmPayrollModel.createPayout(client, {
          payrollItemId: item.id,
          runId: item.payroll_run_id,
          employeeId: item.employee_id,
          amount,
          currency: item.currency,
          provider: created.provider,
          idempotencyKey,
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

      // Providers that return real confirmation immediately (e.g. Stripe transfer)
      // mark the payout paid inside the same transaction with a provider reference.
      if (created.status === "paid" && created.providerReference) {
        const paid = await HrmPayrollModel.recordPayoutPaid(client, payout.id, {
          providerReference: created.providerReference,
          paymentMethod: created.paymentMethod ?? created.provider,
          note: created.note ?? input.note ?? null,
          paidAt: new Date().toISOString(),
          approvedBy: actor.userId,
          destinationMasked: input.destination_masked ?? null,
        });
        if (!paid) throw new AppError("Payout provider confirmation could not be recorded.", 409);
        await HrmPayrollModel.markItemPaid(client, payout.payroll_item_id);
        await HrmPayrollModel.tryMarkRunPaid(client, payout.payroll_run_id);
        const entryGroup = crypto.randomUUID();
        await HrmPayrollModel.insertLedgerEntries(client, [
          {
            entryGroup,
            payoutId: payout.id,
            account: "payroll_expense",
            direction: "D",
            amount,
            currency: payout.currency,
            memo: `Salary payout confirmed by ${created.provider} — ${created.providerReference}`,
            createdBy: actor.userId,
          },
          {
            entryGroup,
            payoutId: payout.id,
            account: "cash_bank",
            direction: "C",
            amount,
            currency: payout.currency,
            memo: `Salary payout confirmed by ${created.provider} — ${created.providerReference}`,
            createdBy: actor.userId,
          },
        ]);
        autoSettled = true;
      }

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: autoSettled ? "payroll_payout.settled" : "payroll_payout.created",
          entityType: "payroll_payout",
          entityId: payout.id,
          newValues: {
            payroll_item_id: payout.payroll_item_id,
            amount: payout.amount,
            currency: payout.currency,
            provider: payout.provider,
            status: autoSettled ? "paid" : payout.status,
            provider_reference: created.providerReference ?? null,
          },
        },
        client,
      );
    });

    const detail = await getPayoutDetailOrThrow(payoutId);
    if (autoSettled) {
      await notifyPayoutPaid(detail);
    }
    return { ...detail, duplicate };
  },

  async settlePayout(id: string, input: SettlePayoutInput, actor: Actor) {
    await withTransaction(async (client) => {
      const payout = await HrmPayrollModel.findPayoutForUpdate(client, id);
      if (!payout) throw new AppError("Payout not found.", 404);
      if (payout.archived_at) {
        throw new AppError("Payout has been archived and cannot be modified.", 409);
      }
      if (payout.status === "paid") {
        throw new AppError("Payout has already been marked paid.", 409);
      }
      if (payout.status !== "pending") {
        throw new AppError(`Payout cannot be settled while its status is '${payout.status}'.`, 409);
      }

      const provider = getPayoutProvider(payout.provider);
      let settled;
      try {
        settled = await provider.settlePayout({
          payoutId: payout.id,
          amount: Number(payout.amount),
          currency: payout.currency,
          providerReference: input.provider_reference,
          paymentMethod: input.payment_method,
          paidAt: input.paid_at,
          note: input.note ?? payout.note,
        });
      } catch (err) {
        throw new AppError(err instanceof Error ? err.message : "Payout settlement failed.", 400);
      }

      let updated;
      try {
        updated = await HrmPayrollModel.recordPayoutPaid(client, payout.id, {
          providerReference: settled.providerReference,
          paymentMethod: settled.paymentMethod,
          note: settled.note ?? input.note ?? null,
          paidAt: settled.paidAt,
          approvedBy: actor.userId,
          destinationMasked: input.destination_masked ?? payout.destination_masked,
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new AppError(
            "That external payment reference has already been recorded for another payout.",
            409,
          );
        }
        throw err;
      }
      if (!updated) throw new AppError("Payout could not be settled.", 409);

      await HrmPayrollModel.markItemPaid(client, payout.payroll_item_id);
      await HrmPayrollModel.tryMarkRunPaid(client, payout.payroll_run_id);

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
          memo: `Salary payout settled — ${settled.providerReference}`,
          createdBy: actor.userId,
        },
        {
          entryGroup,
          payoutId: payout.id,
          account: "cash_bank",
          direction: "C",
          amount,
          currency: payout.currency,
          memo: `Salary payout settled — ${settled.providerReference}`,
          createdBy: actor.userId,
        },
      ]);

      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "payroll_payout.settled",
          entityType: "payroll_payout",
          entityId: payout.id,
          oldValues: { status: payout.status },
          newValues: {
            status: updated.status,
            provider_reference: updated.provider_reference,
            payment_method: updated.payment_method,
            paid_at: updated.paid_at,
            ledger_group: entryGroup,
          },
        },
        client,
      );
    });

    const detail = await getPayoutDetailOrThrow(id);
    await notifyPayoutPaid(detail);
    return detail;
  },

  async cancelPayout(id: string, note: string | undefined, actor: Actor) {
    await withTransaction(async (client) => {
      const payout = await HrmPayrollModel.findPayoutForUpdate(client, id);
      if (!payout) throw new AppError("Payout not found.", 404);
      if (payout.archived_at) {
        throw new AppError("Payout has been archived and cannot be modified.", 409);
      }
      if (payout.status !== "pending") {
        throw new AppError("Only pending payouts can be cancelled.", 409);
      }
      const provider = getPayoutProvider(payout.provider);
      await provider.cancelPayout({ payoutId: payout.id, reason: note ?? null });
      const cancelled = await HrmPayrollModel.cancelPayout(client, payout.id, actor.userId, note ?? null);
      if (!cancelled) throw new AppError("Payout could not be cancelled.", 409);
      await HrmAuditService.record(
        {
          ...actorAudit(actor),
          action: "payroll_payout.cancelled",
          entityType: "payroll_payout",
          entityId: payout.id,
          oldValues: { status: payout.status },
          newValues: { status: cancelled.status, note: note ?? null },
        },
        client,
      );
    });
    return getPayoutDetailOrThrow(id);
  },

  /**
   * Admin-only removal of an individual payout.
   * - Paid payout / existing ledger entries: preserve the transaction and
   *   ledger as an audit trail by archiving the payout so it disappears from
   *   active payout lists/totals and never triggers another payment.
   * - Pending / failed / cancelled payout with no ledger: cancel any pending
   *   provider instruction, then hard-delete the payout record safely.
   */
  async deletePayout(id: string, actor: Actor) {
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
        const provider = getPayoutProvider(payout.provider);
        try {
          await provider.cancelPayout({ payoutId: payout.id, reason: "Deleted by administrator" });
        } catch (err) {
          throw new AppError(
            err instanceof Error
              ? err.message
              : "Pending payout could not be cancelled with the payment provider.",
            409,
          );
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
