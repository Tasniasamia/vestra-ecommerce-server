import type { PoolClient } from "pg";
import { query, runQuery } from "../../config/db";

export interface PayrollPolicyRecord {
  id: string;
  version: number;
  effective_from: string;
  currency: string;
  late_grace_minutes: number;
  early_leave_grace_minutes: number;
  late_penalty_amount: string;
  early_leave_penalty_amount: string;
  late_free_occurrences: number;
  absence_penalty_multiplier: string;
  unpaid_leave_penalty_multiplier: string;
  overtime_multiplier: string;
  weekly_off_days: number[];
  standard_workday_minutes: number;
  net_pay_floor_zero: boolean;
  late_deduction_method: "per_minute" | "flat_per_occurrence";
  notes: string | null;
  created_by: string | null;
  created_at: string;
}

export interface PayrollRunRecord {
  id: string;
  period_year: number;
  period_month: number;
  period_start: string;
  period_end: string;
  pay_date: string;
  policy_version_id: string;
  status: "draft" | "calculated" | "approved" | "paid" | "cancelled";
  currency: string;
  total_gross: string;
  total_deductions: string;
  total_net: string;
  notes: string | null;
  calculated_by: string | null;
  calculated_at: string | null;
  approved_by: string | null;
  approved_at: string | null;
  paid_at: string | null;
  archived_at: string | null;
  archived_by: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  policy_version?: number;
  item_count?: number;
}

export interface PayrollItemRecord {
  id: string;
  payroll_run_id: string;
  employee_id: string;
  employee_code: string | null;
  employee_name: string;
  department: string | null;
  designation: string | null;
  joined_at: string | null;
  salary_revision_id: string | null;
  currency: string;
  basic_salary: string;
  allowances_total: string;
  gross_salary: string;
  prorated_gross: string;
  standard_workdays: number;
  eligible_workdays: number;
  scheduled_days: number;
  present_days: string;
  paid_leave_days: string;
  unpaid_leave_days: string;
  absent_days: string;
  half_days: string;
  holiday_days: number;
  weekly_off_days: number;
  unpaid_holiday_days: number;
  late_count: number;
  early_leave_count: number;
  total_late_minutes: number;
  total_early_minutes: number;
  overtime_minutes: number;
  overtime_pay: string;
  late_deduction: string;
  early_leave_deduction: string;
  absence_deduction: string;
  unpaid_leave_deduction: string;
  half_day_deduction: string;
  unpaid_holiday_deduction: string;
  adjustments_addition: string;
  adjustments_deduction: string;
  total_deductions: string;
  net_pay: string;
  calculation_breakdown: Record<string, unknown>;
  status: "draft" | "approved" | "paid" | "on_hold";
  created_at: string;
  updated_at: string;
}

export interface PayrollItemWithPayout extends PayrollItemRecord {
  payout_id: string | null;
  payout_status: string | null;
  payout_provider: string | null;
  payout_payment_status: string | null;
  payout_reference: string | null;
  payout_method: string | null;
  payout_destination_masked: string | null;
  payout_note: string | null;
  payout_paid_at: string | null;
  payout_created_at: string | null;
}

export interface EmployeePayslipRecord extends PayrollItemWithPayout {
  period_year: number;
  period_month: number;
  period_start: string;
  period_end: string;
  pay_date: string;
}

export interface PayrollAdjustmentRecord {
  id: string;
  payroll_run_id: string;
  employee_id: string;
  kind: "addition" | "deduction";
  label: string;
  amount: string;
  reason: string | null;
  idempotency_key: string | null;
  authorized_by: string | null;
  created_by: string | null;
  created_at: string;
}

export interface PayrollPayoutRecord {
  id: string;
  payroll_item_id: string;
  payroll_run_id: string;
  employee_id: string;
  amount: string;
  currency: string;
  provider: "stripe" | "cash" | string;
  status: "pending" | "paid" | "failed" | "cancelled";
  idempotency_key: string;
  provider_reference: string | null;
  payment_method: string | null;
  destination_masked: string | null;
  note: string | null;
  requested_by: string | null;
  approved_by: string | null;
  paid_at: string | null;
  archived_at: string | null;
  archived_by: string | null;
  stripe_checkout_session_id: string | null;
  stripe_payment_intent_id: string | null;
  stripe_payment_status: string | null;
  stripe_checkout_url: string | null;
  transaction_reference: string | null;
  payment_status: string;
  failure_reason: string | null;
  confirmed_at: string | null;
  confirmed_by_user_id: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PayrollPayoutWithDetails extends PayrollPayoutRecord {
  employee_name: string;
  employee_code: string | null;
  employee_user_id: string;
  employee_email: string;
  period_year: number;
  period_month: number;
  payroll_item_net_pay: string;
}

export interface PayoutConfirmationTokenRecord {
  id: string;
  payout_id: string;
  employee_id: string;
  user_id: string;
  email: string;
  token_hash: string;
  expires_at: string;
  used_at: string | null;
  confirmed_at: string | null;
  cancelled_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface PayrollItemInsert {
  employeeId: string;
  employeeCode: string | null;
  employeeName: string;
  department: string | null;
  designation: string | null;
  joinedAt: string | null;
  salaryRevisionId: string | null;
  currency: string;
  basicSalary: number;
  allowancesTotal: number;
  grossSalary: number;
  proratedGross: number;
  standardWorkdays: number;
  eligibleWorkdays: number;
  scheduledDays: number;
  presentDays: number;
  paidLeaveDays: number;
  unpaidLeaveDays: number;
  absentDays: number;
  halfDays: number;
  holidayDays: number;
  weeklyOffDays: number;
  unpaidHolidayDays: number;
  lateCount: number;
  earlyLeaveCount: number;
  totalLateMinutes: number;
  totalEarlyMinutes: number;
  overtimeMinutes: number;
  overtimePay: number;
  lateDeduction: number;
  earlyLeaveDeduction: number;
  absenceDeduction: number;
  unpaidLeaveDeduction: number;
  halfDayDeduction: number;
  unpaidHolidayDeduction: number;
  adjustmentsAddition: number;
  adjustmentsDeduction: number;
  totalDeductions: number;
  netPay: number;
  calculationBreakdown: Record<string, unknown>;
}

export const HrmPayrollModel = {
  /* ----------------------------- Policies ----------------------------- */
  async listPolicies(): Promise<PayrollPolicyRecord[]> {
    const { rows } = await query<PayrollPolicyRecord>(
      "SELECT * FROM payroll_policies ORDER BY version DESC",
    );
    return rows;
  },

  async findPolicyById(id: string, client?: PoolClient): Promise<PayrollPolicyRecord | null> {
    const { rows } = await runQuery<PayrollPolicyRecord>(
      client,
      "SELECT * FROM payroll_policies WHERE id = $1 LIMIT 1",
      [id],
    );
    return rows[0] ?? null;
  },

  async findLatestPolicyForPeriod(
    periodEnd: string,
    client?: PoolClient,
  ): Promise<PayrollPolicyRecord | null> {
    const { rows } = await runQuery<PayrollPolicyRecord>(
      client,
      `SELECT * FROM payroll_policies
       WHERE effective_from <= $1::date
       ORDER BY effective_from DESC, version DESC
       LIMIT 1`,
      [periodEnd],
    );
    return rows[0] ?? null;
  },

  async createPolicy(
    client: PoolClient,
    input: {
      effectiveFrom: string;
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
      notes?: string | null;
      createdBy: string;
    },
  ): Promise<PayrollPolicyRecord> {
    const { rows } = await client.query<PayrollPolicyRecord>(
      `INSERT INTO payroll_policies
         (version, effective_from, currency, late_grace_minutes, early_leave_grace_minutes,
          late_penalty_amount, early_leave_penalty_amount, late_free_occurrences,
          absence_penalty_multiplier, unpaid_leave_penalty_multiplier, overtime_multiplier,
          weekly_off_days, standard_workday_minutes, net_pay_floor_zero, late_deduction_method,
          notes, created_by)
       VALUES (
         (SELECT COALESCE(MAX(version), 0) + 1 FROM payroll_policies),
         $1::date, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::int[], $12, $13, $14, $15, $16
       )
       RETURNING *`,
      [
        input.effectiveFrom,
        input.currency,
        input.lateGraceMinutes,
        input.earlyLeaveGraceMinutes,
        input.latePenaltyAmount,
        input.earlyLeavePenaltyAmount,
        input.lateFreeOccurrences,
        input.absencePenaltyMultiplier,
        input.unpaidLeavePenaltyMultiplier,
        input.overtimeMultiplier,
        input.weeklyOffDays,
        input.standardWorkdayMinutes,
        input.netPayFloorZero,
        input.lateDeductionMethod,
        input.notes ?? null,
        input.createdBy,
      ],
    );
    return rows[0];
  },

  /* ------------------------------- Runs ------------------------------- */
  async listRuns(filters: {
    year?: number;
    status?: string;
    page: number;
    limit: number;
  }): Promise<{ runs: PayrollRunRecord[]; total: number }> {
    const conditions: string[] = [`r.archived_at IS NULL`];
    const values: unknown[] = [];
    let idx = 1;
    if (filters.year) {
      conditions.push(`r.period_year = $${idx++}`);
      values.push(filters.year);
    }
    if (filters.status) {
      conditions.push(`r.status = $${idx++}`);
      values.push(filters.status);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const offset = (filters.page - 1) * filters.limit;
    const [countRes, listRes] = await Promise.all([
      query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM payroll_runs r ${where}`, values),
      query<PayrollRunRecord>(
        `SELECT r.*, p.version AS policy_version,
                (SELECT COUNT(*)::int FROM payroll_items pi WHERE pi.payroll_run_id = r.id) AS item_count
         FROM payroll_runs r
         JOIN payroll_policies p ON p.id = r.policy_version_id
         ${where}
         ORDER BY r.period_year DESC, r.period_month DESC, r.created_at DESC
         LIMIT $${idx++} OFFSET $${idx++}`,
        [...values, filters.limit, offset],
      ),
    ]);
    return { runs: listRes.rows, total: Number(countRes.rows[0]?.count ?? 0) };
  },

  async findRunById(id: string, client?: PoolClient): Promise<PayrollRunRecord | null> {
    const { rows } = await runQuery<PayrollRunRecord>(
      client,
      `SELECT r.*, p.version AS policy_version,
              (SELECT COUNT(*)::int FROM payroll_items pi WHERE pi.payroll_run_id = r.id) AS item_count
       FROM payroll_runs r
       JOIN payroll_policies p ON p.id = r.policy_version_id
       WHERE r.id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ?? null;
  },

  async findRunForUpdate(client: PoolClient, id: string): Promise<PayrollRunRecord | null> {
    const { rows } = await client.query<PayrollRunRecord>(
      "SELECT * FROM payroll_runs WHERE id = $1 FOR UPDATE",
      [id],
    );
    return rows[0] ?? null;
  },

  async createRun(
    client: PoolClient,
    input: {
      year: number;
      month: number;
      periodStart: string;
      periodEnd: string;
      payDate: string;
      policyVersionId: string;
      currency: string;
      notes?: string | null;
      createdBy: string;
    },
  ): Promise<PayrollRunRecord> {
    const { rows } = await client.query<PayrollRunRecord>(
      `INSERT INTO payroll_runs
         (period_year, period_month, period_start, period_end, pay_date,
          policy_version_id, currency, notes, created_by)
       VALUES ($1,$2,$3::date,$4::date,$5::date,$6,$7,$8,$9)
       RETURNING *`,
      [
        input.year,
        input.month,
        input.periodStart,
        input.periodEnd,
        input.payDate,
        input.policyVersionId,
        input.currency,
        input.notes ?? null,
        input.createdBy,
      ],
    );
    return rows[0];
  },

  async markRunCalculated(
    client: PoolClient,
    id: string,
    input: { totalGross: number; totalDeductions: number; totalNet: number; calculatedBy: string },
  ): Promise<PayrollRunRecord | null> {
    const { rows } = await client.query<PayrollRunRecord>(
      `UPDATE payroll_runs SET
         status = 'calculated',
         total_gross = $2, total_deductions = $3, total_net = $4,
         calculated_by = $5, calculated_at = NOW(), updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id, input.totalGross, input.totalDeductions, input.totalNet, input.calculatedBy],
    );
    return rows[0] ?? null;
  },

  async markRunApproved(
    client: PoolClient,
    id: string,
    approvedBy: string,
  ): Promise<PayrollRunRecord | null> {
    const { rows } = await client.query<PayrollRunRecord>(
      `UPDATE payroll_runs SET
         status = 'approved', approved_by = $2, approved_at = NOW(), updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id, approvedBy],
    );
    return rows[0] ?? null;
  },

  async markRunCancelled(client: PoolClient, id: string): Promise<PayrollRunRecord | null> {
    const { rows } = await client.query<PayrollRunRecord>(
      `UPDATE payroll_runs SET status = 'cancelled', updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id],
    );
    return rows[0] ?? null;
  },

  async archiveRun(
    client: PoolClient,
    id: string,
    archivedBy: string,
  ): Promise<PayrollRunRecord | null> {
    const { rows } = await client.query<PayrollRunRecord>(
      `UPDATE payroll_runs SET archived_at = NOW(), archived_by = $2, updated_at = NOW()
       WHERE id = $1 AND archived_at IS NULL RETURNING *`,
      [id, archivedBy],
    );
    return rows[0] ?? null;
  },

  async tryMarkRunPaid(client: PoolClient, runId: string): Promise<boolean> {
    const { rows } = await client.query<PayrollRunRecord>(
      `UPDATE payroll_runs r SET status = 'paid', paid_at = COALESCE(paid_at, NOW()), updated_at = NOW()
       WHERE r.id = $1 AND r.status = 'approved' AND r.archived_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM payroll_items pi
           WHERE pi.payroll_run_id = r.id
             AND (pi.status = 'on_hold' OR (pi.net_pay > 0 AND pi.status <> 'paid'))
         )
       RETURNING *`,
      [runId],
    );
    return Boolean(rows[0]);
  },

  /* ------------------------------- Items ------------------------------ */
  async listItems(runId: string, client?: PoolClient): Promise<PayrollItemWithPayout[]> {
    const { rows } = await runQuery<PayrollItemWithPayout>(
      client,
      `SELECT pi.*,
              pp.id AS payout_id, pp.status AS payout_status, pp.provider AS payout_provider,
              pp.payment_status AS payout_payment_status,
              pp.provider_reference AS payout_reference, pp.payment_method AS payout_method,
              pp.destination_masked AS payout_destination_masked, pp.note AS payout_note,
              pp.paid_at AS payout_paid_at, pp.created_at AS payout_created_at
       FROM payroll_items pi
       LEFT JOIN LATERAL (
         SELECT * FROM payroll_payouts p
         WHERE p.payroll_item_id = pi.id AND p.archived_at IS NULL
         ORDER BY (p.status IN ('pending','paid')) DESC, p.created_at DESC
         LIMIT 1
       ) pp ON TRUE
       WHERE pi.payroll_run_id = $1
       ORDER BY pi.employee_name ASC`,
      [runId],
    );
    return rows;
  },

  async deleteItemsForRun(client: PoolClient, runId: string): Promise<void> {
    await client.query("DELETE FROM payroll_items WHERE payroll_run_id = $1", [runId]);
  },

  async insertItem(
    client: PoolClient,
    runId: string,
    item: PayrollItemInsert,
  ): Promise<PayrollItemRecord> {
    const { rows } = await client.query<PayrollItemRecord>(
      `INSERT INTO payroll_items (
         payroll_run_id, employee_id, employee_code, employee_name, department, designation,
         joined_at, salary_revision_id, currency, basic_salary, allowances_total, gross_salary,
         prorated_gross, standard_workdays, eligible_workdays, scheduled_days, present_days,
         paid_leave_days, unpaid_leave_days, absent_days, half_days, holiday_days, weekly_off_days,
         unpaid_holiday_days, late_count, early_leave_count, total_late_minutes, total_early_minutes,
         overtime_minutes, overtime_pay, late_deduction, early_leave_deduction, absence_deduction,
         unpaid_leave_deduction, half_day_deduction, unpaid_holiday_deduction, adjustments_addition,
         adjustments_deduction, total_deductions, net_pay, calculation_breakdown
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,
         $24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41::jsonb
       ) RETURNING *`,
      [
        runId,
        item.employeeId,
        item.employeeCode,
        item.employeeName,
        item.department,
        item.designation,
        item.joinedAt,
        item.salaryRevisionId,
        item.currency,
        item.basicSalary,
        item.allowancesTotal,
        item.grossSalary,
        item.proratedGross,
        item.standardWorkdays,
        item.eligibleWorkdays,
        item.scheduledDays,
        item.presentDays,
        item.paidLeaveDays,
        item.unpaidLeaveDays,
        item.absentDays,
        item.halfDays,
        item.holidayDays,
        item.weeklyOffDays,
        item.unpaidHolidayDays,
        item.lateCount,
        item.earlyLeaveCount,
        item.totalLateMinutes,
        item.totalEarlyMinutes,
        item.overtimeMinutes,
        item.overtimePay,
        item.lateDeduction,
        item.earlyLeaveDeduction,
        item.absenceDeduction,
        item.unpaidLeaveDeduction,
        item.halfDayDeduction,
        item.unpaidHolidayDeduction,
        item.adjustmentsAddition,
        item.adjustmentsDeduction,
        item.totalDeductions,
        item.netPay,
        JSON.stringify(item.calculationBreakdown),
      ],
    );
    return rows[0];
  },

  async approveItemsForRun(client: PoolClient, runId: string): Promise<void> {
    await client.query(
      `UPDATE payroll_items SET
         status = CASE WHEN net_pay > 0 THEN 'approved' WHEN net_pay = 0 THEN 'paid' ELSE 'on_hold' END,
         updated_at = NOW()
       WHERE payroll_run_id = $1 AND status = 'draft'`,
      [runId],
    );
  },

  async markItemPaid(client: PoolClient, itemId: string): Promise<void> {
    await client.query(
      "UPDATE payroll_items SET status = 'paid', updated_at = NOW() WHERE id = $1",
      [itemId],
    );
  },

  async listEmployeePayslips(employeeId: string): Promise<EmployeePayslipRecord[]> {
    const { rows } = await query<EmployeePayslipRecord>(
      `SELECT pi.*, r.period_year, r.period_month, r.period_start, r.period_end, r.pay_date,
              pp.id AS payout_id, pp.status AS payout_status, pp.provider AS payout_provider,
              pp.payment_status AS payout_payment_status,
              pp.provider_reference AS payout_reference,
              pp.payment_method AS payout_method, pp.destination_masked AS payout_destination_masked,
              pp.paid_at AS payout_paid_at
       FROM payroll_items pi
       JOIN payroll_runs r ON r.id = pi.payroll_run_id
       LEFT JOIN LATERAL (
         SELECT * FROM payroll_payouts p
         WHERE p.payroll_item_id = pi.id AND p.archived_at IS NULL
         ORDER BY (p.status IN ('pending','paid')) DESC, p.created_at DESC
         LIMIT 1
       ) pp ON TRUE
       WHERE pi.employee_id = $1 AND r.status IN ('approved','paid') AND pi.status IN ('approved','paid')
         AND r.archived_at IS NULL
       ORDER BY r.period_year DESC, r.period_month DESC`,
      [employeeId],
    );
    return rows;
  },

  async findPayslipForEmployee(
    itemId: string,
    employeeId: string,
  ): Promise<Record<string, unknown> | null> {
    const { rows } = await query<Record<string, unknown>>(
      `SELECT pi.*, r.period_year, r.period_month, r.period_start, r.period_end, r.pay_date,
              r.status AS run_status, r.policy_version_id, p.version AS policy_version,
              pp.id AS payout_id, pp.status AS payout_status, pp.provider AS payout_provider,
              pp.payment_status AS payout_payment_status,
              pp.provider_reference AS payout_reference,
              pp.payment_method AS payout_method, pp.destination_masked AS payout_destination_masked,
              pp.paid_at AS payout_paid_at
       FROM payroll_items pi
       JOIN payroll_runs r ON r.id = pi.payroll_run_id
       JOIN payroll_policies p ON p.id = r.policy_version_id
       LEFT JOIN LATERAL (
         SELECT * FROM payroll_payouts pp0
         WHERE pp0.payroll_item_id = pi.id AND pp0.archived_at IS NULL
         ORDER BY (pp0.status IN ('pending','paid')) DESC, pp0.created_at DESC
         LIMIT 1
       ) pp ON TRUE
       WHERE pi.id = $1 AND pi.employee_id = $2
         AND r.status IN ('approved','paid') AND pi.status IN ('approved','paid')
         AND r.archived_at IS NULL
       LIMIT 1`,
      [itemId, employeeId],
    );
    return rows[0] ?? null;
  },

  /* ---------------------------- Adjustments --------------------------- */
  async listAdjustments(runId: string, client?: PoolClient): Promise<PayrollAdjustmentRecord[]> {
    const { rows } = await runQuery<PayrollAdjustmentRecord>(
      client,
      "SELECT * FROM payroll_adjustments WHERE payroll_run_id = $1 ORDER BY created_at ASC",
      [runId],
    );
    return rows;
  },

  async createAdjustment(
    client: PoolClient,
    input: {
      runId: string;
      employeeId: string;
      kind: "addition" | "deduction";
      label: string;
      amount: number;
      reason?: string | null;
      idempotencyKey?: string | null;
      authorizedBy: string;
      createdBy: string;
    },
  ): Promise<PayrollAdjustmentRecord> {
    const { rows } = await client.query<PayrollAdjustmentRecord>(
      `INSERT INTO payroll_adjustments
         (payroll_run_id, employee_id, kind, label, amount, reason, idempotency_key, authorized_by, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [
        input.runId,
        input.employeeId,
        input.kind,
        input.label,
        input.amount,
        input.reason ?? null,
        input.idempotencyKey ?? null,
        input.authorizedBy,
        input.createdBy,
      ],
    );
    return rows[0];
  },

  async findAdjustmentByKey(
    key: string,
    client?: PoolClient,
  ): Promise<PayrollAdjustmentRecord | null> {
    const { rows } = await runQuery<PayrollAdjustmentRecord>(
      client,
      "SELECT * FROM payroll_adjustments WHERE idempotency_key = $1 LIMIT 1",
      [key],
    );
    return rows[0] ?? null;
  },

  async deleteAdjustment(client: PoolClient, runId: string, adjustmentId: string): Promise<boolean> {
    const res = await client.query(
      "DELETE FROM payroll_adjustments WHERE id = $1 AND payroll_run_id = $2",
      [adjustmentId, runId],
    );
    return (res.rowCount ?? 0) > 0;
  },

  /* ------------------------------ Payouts ----------------------------- */
  async listPayouts(filters: {
    runId?: string;
    employeeId?: string;
    status?: string;
    provider?: string;
    paymentStatus?: string;
    page: number;
    limit: number;
  }): Promise<{ payouts: PayrollPayoutWithDetails[]; total: number }> {
    const conditions: string[] = [`pr.archived_at IS NULL`, `pp.archived_at IS NULL`];
    const values: unknown[] = [];
    let idx = 1;
    if (filters.runId) {
      conditions.push(`pp.payroll_run_id = $${idx++}`);
      values.push(filters.runId);
    }
    if (filters.employeeId) {
      conditions.push(`pp.employee_id = $${idx++}`);
      values.push(filters.employeeId);
    }
    if (filters.status) {
      conditions.push(`pp.status = $${idx++}`);
      values.push(filters.status);
    }
    if (filters.provider) {
      conditions.push(`pp.provider = $${idx++}`);
      values.push(filters.provider);
    }
    if (filters.paymentStatus) {
      conditions.push(`pp.payment_status = $${idx++}`);
      values.push(filters.paymentStatus);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const offset = (filters.page - 1) * filters.limit;
    const [countRes, listRes] = await Promise.all([
      query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM payroll_payouts pp
         JOIN payroll_runs pr ON pr.id = pp.payroll_run_id
         ${where}`,
        values,
      ),
      query<PayrollPayoutWithDetails>(
        `SELECT pp.*, u.full_name AS employee_name, u.email AS employee_email,
                e.employee_code, e.user_id AS employee_user_id,
                pr.period_year, pr.period_month, pi.net_pay AS payroll_item_net_pay
         FROM payroll_payouts pp
         JOIN employees e ON e.id = pp.employee_id
         JOIN users u ON u.id = e.user_id
         JOIN payroll_items pi ON pi.id = pp.payroll_item_id
         JOIN payroll_runs pr ON pr.id = pp.payroll_run_id
         ${where}
         ORDER BY pp.created_at DESC
         LIMIT $${idx++} OFFSET $${idx++}`,
        [...values, filters.limit, offset],
      ),
    ]);
    return { payouts: listRes.rows, total: Number(countRes.rows[0]?.count ?? 0) };
  },

  async findPayoutById(id: string, client?: PoolClient): Promise<PayrollPayoutRecord | null> {
    const { rows } = await runQuery<PayrollPayoutRecord>(
      client,
      "SELECT * FROM payroll_payouts WHERE id = $1 LIMIT 1",
      [id],
    );
    return rows[0] ?? null;
  },

  async findPayoutForUpdate(client: PoolClient, id: string): Promise<PayrollPayoutRecord | null> {
    const { rows } = await client.query<PayrollPayoutRecord>(
      "SELECT * FROM payroll_payouts WHERE id = $1 FOR UPDATE",
      [id],
    );
    return rows[0] ?? null;
  },

  async findPayoutBySessionId(
    sessionId: string,
    client?: PoolClient,
  ): Promise<PayrollPayoutRecord | null> {
    const { rows } = await runQuery<PayrollPayoutRecord>(
      client,
      "SELECT * FROM payroll_payouts WHERE stripe_checkout_session_id = $1 LIMIT 1",
      [sessionId],
    );
    return rows[0] ?? null;
  },

  async findPayoutByPaymentIntentId(
    paymentIntentId: string,
    client?: PoolClient,
  ): Promise<PayrollPayoutRecord | null> {
    const { rows } = await runQuery<PayrollPayoutRecord>(
      client,
      "SELECT * FROM payroll_payouts WHERE stripe_payment_intent_id = $1 LIMIT 1",
      [paymentIntentId],
    );
    return rows[0] ?? null;
  },

  async findPayoutByItemId(
    itemId: string,
    client?: PoolClient,
  ): Promise<PayrollPayoutRecord | null> {
    const { rows } = await runQuery<PayrollPayoutRecord>(
      client,
      "SELECT * FROM payroll_payouts WHERE payroll_item_id = $1 AND archived_at IS NULL ORDER BY (status IN ('pending','paid')) DESC, created_at DESC LIMIT 1",
      [itemId],
    );
    return rows[0] ?? null;
  },

  async findPayoutByIdempotencyKey(
    key: string,
    client?: PoolClient,
  ): Promise<PayrollPayoutRecord | null> {
    const { rows } = await runQuery<PayrollPayoutRecord>(
      client,
      "SELECT * FROM payroll_payouts WHERE idempotency_key = $1 LIMIT 1",
      [key],
    );
    return rows[0] ?? null;
  },

  async findPayoutWithDetails(
    id: string,
    client?: PoolClient,
  ): Promise<PayrollPayoutWithDetails | null> {
    const { rows } = await runQuery<PayrollPayoutWithDetails>(
      client,
      `SELECT pp.*, u.full_name AS employee_name, u.email AS employee_email,
              e.employee_code, e.user_id AS employee_user_id,
              pr.period_year, pr.period_month, pi.net_pay AS payroll_item_net_pay
       FROM payroll_payouts pp
       JOIN employees e ON e.id = pp.employee_id
       JOIN users u ON u.id = e.user_id
       JOIN payroll_items pi ON pi.id = pp.payroll_item_id
       JOIN payroll_runs pr ON pr.id = pp.payroll_run_id
       WHERE pp.id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ?? null;
  },

  async createPayout(
    client: PoolClient,
    input: {
      payrollItemId: string;
      runId: string;
      employeeId: string;
      amount: number;
      currency: string;
      provider: string;
      idempotencyKey: string;
      paymentMethod?: string | null;
      paymentStatus?: string;
      destinationMasked?: string | null;
      note?: string | null;
      requestedBy: string;
    },
  ): Promise<PayrollPayoutRecord> {
    const { rows } = await client.query<PayrollPayoutRecord>(
      `INSERT INTO payroll_payouts
         (payroll_item_id, payroll_run_id, employee_id, amount, currency, provider,
          idempotency_key, payment_method, payment_status, destination_masked, note, requested_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [
        input.payrollItemId,
        input.runId,
        input.employeeId,
        input.amount,
        input.currency,
        input.provider,
        input.idempotencyKey,
        input.paymentMethod ?? input.provider,
        input.paymentStatus ?? "pending",
        input.destinationMasked ?? null,
        input.note ?? null,
        input.requestedBy,
      ],
    );
    return rows[0];
  },

  async attachStripeCheckoutSession(
    client: PoolClient,
    id: string,
    input: {
      sessionId: string;
      checkoutUrl: string;
      paymentIntentId?: string | null;
      stripePaymentStatus?: string | null;
      paymentStatus?: string;
    },
  ): Promise<PayrollPayoutRecord | null> {
    const { rows } = await client.query<PayrollPayoutRecord>(
      `UPDATE payroll_payouts SET
         stripe_checkout_session_id = $2,
         stripe_checkout_url = $3,
         stripe_payment_intent_id = COALESCE($4, stripe_payment_intent_id),
         stripe_payment_status = COALESCE($5, stripe_payment_status),
         payment_status = COALESCE($6, payment_status),
         payment_method = 'stripe',
         updated_at = NOW()
       WHERE id = $1 AND status = 'pending' AND archived_at IS NULL
       RETURNING *`,
      [
        id,
        input.sessionId,
        input.checkoutUrl,
        input.paymentIntentId ?? null,
        input.stripePaymentStatus ?? null,
        input.paymentStatus ?? null,
      ],
    );
    return rows[0] ?? null;
  },

  async updateStripePayoutStatus(
    client: PoolClient,
    id: string,
    input: {
      sessionId?: string | null;
      paymentIntentId?: string | null;
      stripePaymentStatus?: string | null;
      paymentStatus?: string | null;
      failureReason?: string | null;
      note?: string | null;
    },
  ): Promise<PayrollPayoutRecord | null> {
    const { rows } = await client.query<PayrollPayoutRecord>(
      `UPDATE payroll_payouts SET
         stripe_checkout_session_id = COALESCE($2, stripe_checkout_session_id),
         stripe_payment_intent_id = COALESCE($3, stripe_payment_intent_id),
         stripe_payment_status = COALESCE($4, stripe_payment_status),
         payment_status = COALESCE($5, payment_status),
         failure_reason = COALESCE($6, failure_reason),
         note = COALESCE($7, note),
         updated_at = NOW()
       WHERE id = $1 AND status = 'pending' AND archived_at IS NULL
       RETURNING *`,
      [
        id,
        input.sessionId ?? null,
        input.paymentIntentId ?? null,
        input.stripePaymentStatus ?? null,
        input.paymentStatus ?? null,
        input.failureReason ?? null,
        input.note ?? null,
      ],
    );
    return rows[0] ?? null;
  },

  async recordPayoutPaid(
    client: PoolClient,
    id: string,
    input: {
      providerReference: string;
      transactionReference?: string | null;
      paymentIntentId?: string | null;
      stripePaymentStatus?: string | null;
      paymentMethod: string;
      paymentStatus?: string;
      note?: string | null;
      paidAt?: string | null;
      confirmedAt?: string | null;
      confirmedByUserId?: string | null;
      approvedBy?: string | null;
      destinationMasked?: string | null;
    },
  ): Promise<PayrollPayoutRecord | null> {
    const { rows } = await client.query<PayrollPayoutRecord>(
      `UPDATE payroll_payouts SET
         status = 'paid',
         payment_status = $2,
         provider_reference = $3,
         transaction_reference = COALESCE($4, transaction_reference),
         stripe_payment_intent_id = COALESCE($5, stripe_payment_intent_id),
         stripe_payment_status = COALESCE($6, stripe_payment_status),
         payment_method = $7,
         note = COALESCE($8, note),
         paid_at = COALESCE($9::timestamptz, NOW()),
         confirmed_at = COALESCE($10::timestamptz, confirmed_at),
         confirmed_by_user_id = COALESCE($11, confirmed_by_user_id),
         approved_by = COALESCE($12, approved_by),
         destination_masked = COALESCE($13, destination_masked),
         updated_at = NOW()
       WHERE id = $1 AND status = 'pending' AND archived_at IS NULL
       RETURNING *`,
      [
        id,
        input.paymentStatus ?? "paid",
        input.providerReference,
        input.transactionReference ?? null,
        input.paymentIntentId ?? null,
        input.stripePaymentStatus ?? null,
        input.paymentMethod,
        input.note ?? null,
        input.paidAt ?? null,
        input.confirmedAt ?? null,
        input.confirmedByUserId ?? null,
        input.approvedBy ?? null,
        input.destinationMasked ?? null,
      ],
    );
    return rows[0] ?? null;
  },

  async failPayout(
    client: PoolClient,
    id: string,
    input: {
      status: "failed" | "cancelled";
      paymentStatus?: string;
      stripePaymentStatus?: string | null;
      failureReason?: string | null;
      note?: string | null;
      actorUserId?: string | null;
    },
  ): Promise<PayrollPayoutRecord | null> {
    const { rows } = await client.query<PayrollPayoutRecord>(
      `UPDATE payroll_payouts SET
         status = $2,
         payment_status = COALESCE($3, $2),
         stripe_payment_status = COALESCE($4, stripe_payment_status),
         failure_reason = COALESCE($5, failure_reason),
         note = COALESCE($6, note),
         approved_by = COALESCE($7, approved_by),
         cancelled_at = CASE WHEN $2 = 'cancelled' THEN COALESCE(cancelled_at, NOW()) ELSE cancelled_at END,
         updated_at = NOW()
       WHERE id = $1 AND status = 'pending' AND archived_at IS NULL
       RETURNING *`,
      [
        id,
        input.status,
        input.paymentStatus ?? null,
        input.stripePaymentStatus ?? null,
        input.failureReason ?? null,
        input.note ?? null,
        input.actorUserId ?? null,
      ],
    );
    return rows[0] ?? null;
  },

  async cancelPayout(
    client: PoolClient,
    id: string,
    actorUserId: string,
    note?: string | null,
  ): Promise<PayrollPayoutRecord | null> {
    const { rows } = await client.query<PayrollPayoutRecord>(
      `UPDATE payroll_payouts SET
         status = 'cancelled',
         payment_status = CASE WHEN payment_status = 'employee_confirmed' THEN payment_status ELSE 'cancelled' END,
         cancelled_at = COALESCE(cancelled_at, NOW()),
         approved_by = $2,
         note = COALESCE($3, note),
         updated_at = NOW()
       WHERE id = $1 AND status = 'pending' AND archived_at IS NULL RETURNING *`,
      [id, actorUserId, note ?? null],
    );
    return rows[0] ?? null;
  },

  /* --------------------- Cash payout confirmation tokens ------------------ */

  async insertPayoutToken(
    client: PoolClient,
    input: {
      payoutId: string;
      employeeId: string;
      userId: string;
      email: string;
      tokenHash: string;
      expiresAt: string;
    },
  ): Promise<PayoutConfirmationTokenRecord> {
    const { rows } = await client.query<PayoutConfirmationTokenRecord>(
      `INSERT INTO payout_confirmation_tokens
         (payout_id, employee_id, user_id, email, token_hash, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [
        input.payoutId,
        input.employeeId,
        input.userId,
        input.email,
        input.tokenHash,
        input.expiresAt,
      ],
    );
    return rows[0];
  },

  async findPayoutTokenByHash(
    tokenHash: string,
    client?: PoolClient,
  ): Promise<PayoutConfirmationTokenRecord | null> {
    const { rows } = await runQuery<PayoutConfirmationTokenRecord>(
      client,
      "SELECT * FROM payout_confirmation_tokens WHERE token_hash = $1 LIMIT 1",
      [tokenHash],
    );
    return rows[0] ?? null;
  },

  async findPayoutTokenForUpdate(
    client: PoolClient,
    tokenHash: string,
  ): Promise<PayoutConfirmationTokenRecord | null> {
    const { rows } = await client.query<PayoutConfirmationTokenRecord>(
      "SELECT * FROM payout_confirmation_tokens WHERE token_hash = $1 FOR UPDATE",
      [tokenHash],
    );
    return rows[0] ?? null;
  },

  async markPayoutTokenConfirmed(
    client: PoolClient,
    id: string,
  ): Promise<PayoutConfirmationTokenRecord | null> {
    const { rows } = await client.query<PayoutConfirmationTokenRecord>(
      `UPDATE payout_confirmation_tokens SET
         used_at = NOW(), confirmed_at = NOW()
       WHERE id = $1 AND used_at IS NULL AND cancelled_at IS NULL AND revoked_at IS NULL
       RETURNING *`,
      [id],
    );
    return rows[0] ?? null;
  },

  async markPayoutTokenCancelled(
    client: PoolClient,
    id: string,
  ): Promise<PayoutConfirmationTokenRecord | null> {
    const { rows } = await client.query<PayoutConfirmationTokenRecord>(
      `UPDATE payout_confirmation_tokens SET cancelled_at = NOW()
       WHERE id = $1 AND used_at IS NULL AND cancelled_at IS NULL AND revoked_at IS NULL
       RETURNING *`,
      [id],
    );
    return rows[0] ?? null;
  },

  async revokePayoutTokens(
    client: PoolClient,
    payoutId: string,
  ): Promise<void> {
    await client.query(
      `UPDATE payout_confirmation_tokens
          SET revoked_at = NOW()
        WHERE payout_id = $1
          AND revoked_at IS NULL AND used_at IS NULL AND cancelled_at IS NULL`,
      [payoutId],
    );
  },

  async archivePayout(
    client: PoolClient,
    id: string,
    archivedBy: string,
  ): Promise<PayrollPayoutRecord | null> {
    const { rows } = await client.query<PayrollPayoutRecord>(
      `UPDATE payroll_payouts SET archived_at = NOW(), archived_by = $2, updated_at = NOW()
       WHERE id = $1 AND archived_at IS NULL RETURNING *`,
      [id, archivedBy],
    );
    return rows[0] ?? null;
  },

  async deletePayout(client: PoolClient, id: string): Promise<boolean> {
    const res = await client.query("DELETE FROM payroll_payouts WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },

  async insertLedgerEntries(
    client: PoolClient,
    entries: Array<{
      entryGroup: string;
      payoutId: string;
      account: "payroll_expense" | "salary_payable" | "cash_bank";
      direction: "D" | "C";
      amount: number;
      currency: string;
      memo: string;
      createdBy: string | null;
    }>,
  ): Promise<void> {
    for (const entry of entries) {
      await client.query(
        `INSERT INTO payout_ledger_entries
           (entry_group, payout_id, account, direction, amount, currency, memo, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          entry.entryGroup,
          entry.payoutId,
          entry.account,
          entry.direction,
          entry.amount,
          entry.currency,
          entry.memo,
          entry.createdBy,
        ],
      );
    }
  },

  async listPayoutLedger(payoutId: string): Promise<Record<string, unknown>[]> {
    const { rows } = await query<Record<string, unknown>>(
      "SELECT * FROM payout_ledger_entries WHERE payout_id = $1 ORDER BY id ASC",
      [payoutId],
    );
    return rows;
  },
};
