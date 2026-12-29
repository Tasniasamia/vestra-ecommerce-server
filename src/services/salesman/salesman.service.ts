import { query, withTransaction } from "../../config/db";
import {
  SalesmanModel,
  type AttributionMethod,
  type CustomerAttributionRow,
  type FollowupRow,
  type FollowupStatus,
  type SalesmanPerformanceSettings,
  type SalesmanProfileRow,
} from "../../models/salesman.model";
import { HrmInsightsService } from "../hrm/insights.service";
import { AppError } from "../../utils/AppError";
import { eachDate, todayDhaka } from "../../utils/hrm-date";
import { round2 } from "../hrm/helpers";

export interface SalesmanActor {
  userId: string;
  employeeId: string | null;
  isAdmin: boolean;
}

function resolvePeriod(from?: string, to?: string): { from: string; to: string } {
  const end = to || todayDhaka();
  const start = from || `${end.slice(0, 8)}01`;
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (!dateRe.test(start) || !dateRe.test(end)) {
    throw new AppError("Dates must be provided as YYYY-MM-DD.", 400);
  }
  if (start > end) throw new AppError("from date must be on or before to date.", 400);
  const days = eachDate(start, end);
  if (days.length === 0 || days.length > 366) {
    throw new AppError("Performance period must be between 1 and 366 days.", 400);
  }
  return { from: start, to: end };
}

async function assertActiveSalesmanEmployee(employeeId: string): Promise<SalesmanProfileRow> {
  const profile = await SalesmanModel.findSalesmanById(employeeId);
  if (!profile || !profile.is_salesman) {
    throw new AppError("Salesman not found.", 404);
  }
  if (profile.status === "terminated" || !profile.user_is_active) {
    throw new AppError("Salesman is not active.", 400);
  }
  return profile;
}

/** Active salesman for the authenticated caller; admin accounts cannot use the salesman workspace. */
async function requireCallerSalesman(actor: SalesmanActor): Promise<SalesmanProfileRow> {
  if (actor.isAdmin) {
    throw new AppError("The salesman workspace is only available to designated salesmen.", 403);
  }
  if (!actor.employeeId) {
    throw new AppError("No employee profile is linked to this account.", 403);
  }
  const profile = await SalesmanModel.findSalesmanById(actor.employeeId);
  if (!profile || !profile.is_salesman) {
    throw new AppError("Salesman responsibility is required to access this workspace.", 403);
  }
  if (profile.status === "terminated" || !profile.user_is_active) {
    throw new AppError("Your salesman account is not active.", 403);
  }
  return profile;
}

interface ConfirmationMetrics {
  assigned_orders: number;
  confirmed_orders: number;
  pending_orders: number;
  cancelled_orders: number;
  shipped_orders: number;
  delivered_orders: number;
  confirmed_from_queue: number;
  confirmation_rate: number;
}

interface FollowupMetrics {
  assigned_customers: number;
  total_in_period: number;
  completed: number;
  pending: number;
  overdue: number;
  completion_rate: number;
  last_follow_up_at: string | null;
  completed_all_time: number;
}

function emptyConfirmationMetrics(): ConfirmationMetrics {
  return {
    assigned_orders: 0,
    confirmed_orders: 0,
    pending_orders: 0,
    cancelled_orders: 0,
    shipped_orders: 0,
    delivered_orders: 0,
    confirmed_from_queue: 0,
    confirmation_rate: 0,
  };
}

function emptyFollowupMetrics(): FollowupMetrics {
  return {
    assigned_customers: 0,
    total_in_period: 0,
    completed: 0,
    pending: 0,
    overdue: 0,
    completion_rate: 0,
    last_follow_up_at: null,
    completed_all_time: 0,
  };
}

const FORMULA_TEXT =
  "overall_score = min(100, new_customers / onboarding_target × 100) × onboarding_weight + confirmation_rate × confirmation_weight + followup_completion_rate × followup_weight + hrm_attendance_score × attendance_weight (weights normalised to sum to 1). Rates are 0 when the denominator is 0; each order/follow-up/customer row is counted once per salesman.";

export const SalesmanService = {
  /* ----------------------------- Identity ----------------------------- */
  async getMyProfile(actor: SalesmanActor) {
    const profile = await requireCallerSalesman(actor);
    return {
      profile,
      referral_code: profile.salesman_referral_code,
      referral_link_path: profile.salesman_referral_code
        ? `/register?ref=${encodeURIComponent(profile.salesman_referral_code)}`
        : null,
    };
  },

  /** Lightweight list of active designated salesmen for assignment dropdowns. */
  async listSalesmenDirectory() {
    const salesmen = await SalesmanModel.listSalesmen();
    return salesmen.filter(
      (s) => s.is_salesman && s.status !== "terminated" && s.user_is_active,
    );
  },

  async getAdminCandidates() {
    const { rows } = await query<Record<string, unknown>>(
      `SELECT e.id, e.user_id, e.employee_code, e.department, e.designation, e.status,
              e.is_salesman, e.salesman_referral_code, e.salesman_assigned_at,
              u.full_name, u.email, u.phone, u.avatar_url, u.is_active AS user_is_active,
              u.role AS user_role
       FROM employees e JOIN users u ON u.id = e.user_id
       WHERE u.role = 'employee'
       ORDER BY u.full_name ASC`,
    );
    return rows;
  },

  async assignSalesman(employeeId: string, actorUserId: string) {
    const profile = await SalesmanModel.assignSalesman(employeeId, actorUserId);
    return {
      profile,
      referral_code: profile.salesman_referral_code,
      referral_link_path: profile.salesman_referral_code
        ? `/register?ref=${encodeURIComponent(profile.salesman_referral_code)}`
        : null,
    };
  },

  async removeSalesman(employeeId: string, actorUserId: string) {
    return SalesmanModel.removeSalesman(employeeId, actorUserId);
  },

  /* ----------------------------- Customers ----------------------------- */
  async listMyCustomers(actor: SalesmanActor, filters: { search?: string; from?: string; to?: string }) {
    const profile = await requireCallerSalesman(actor);
    const period =
      filters.from || filters.to
        ? resolvePeriod(filters.from ?? `${(filters.to ?? todayDhaka()).slice(0, 8)}01`, filters.to)
        : null;
    return SalesmanModel.listAttributedCustomers({
      salesmanEmployeeId: profile.id,
      search: filters.search,
      // Include pending (unverified) attributions so salesmen can see assisted
      // registrations awaiting OTP; only verified ones are counted in metrics.
      verifiedOnly: false,
      from: period?.from,
      to: period?.to,
      includeUnverified: true,
    });
  },

  async listAllCustomers(filters: {
    salesman_employee_id?: string;
    search?: string;
    from?: string;
    to?: string;
  }) {
    const period = filters.from || filters.to ? resolvePeriod(filters.from, filters.to) : null;
    return SalesmanModel.listAttributedCustomers({
      salesmanEmployeeId: filters.salesman_employee_id,
      search: filters.search,
      from: period?.from,
      to: period?.to,
      includeUnverified: true,
    });
  },

  /**
   * Assisted registration: an active salesman onboards a brand-new customer in
   * person. Existing accounts (verified or unverified) are rejected so they are
   * never re-attributed or counted as new. Attribution activates only after the
   * customer verifies the emailed OTP, matching the normal auth flow.
   */
  async assistedRegister(
    actor: SalesmanActor,
    input: {
      full_name: string;
      email: string;
      password_hash: string;
      phone?: string;
    },
    issueOtp: (userId: string) => Promise<void>,
  ) {
    const profile = await requireCallerSalesman(actor);
    let createdUser: { id: string; email: string; full_name: string } | null = null;
    try {
      createdUser = await withTransaction(async (client) => {
        const existing = await client.query<{ id: string }>(
          "SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
          [input.email],
        );
        if (existing.rowCount) {
          throw new AppError("A user with this email already exists.", 409);
        }
        const userRes = await client.query<{ id: string; email: string; full_name: string }>(
          `INSERT INTO users (full_name, email, password_hash, phone, role)
           VALUES ($1, LOWER($2), $3, $4, 'customer')
           RETURNING id, email, full_name`,
          [input.full_name, input.email, input.password_hash, input.phone ?? null],
        );
        const created = userRes.rows[0];
        await SalesmanModel.createPendingAttribution(client, {
          customerUserId: created.id,
          salesmanEmployeeId: profile.id,
          method: "assisted_registration",
          referralCode: profile.salesman_referral_code,
          createdByUserId: actor.userId,
        });
        return created;
      });
    } catch (err) {
      // Unique email race condition → consistent 409 rather than 500.
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code?: string }).code === "23505"
      ) {
        throw new AppError("A user with this email already exists.", 409);
      }
      throw err;
    }
    if (!createdUser) throw new AppError("Customer could not be created.", 500);

    try {
      await issueOtp(createdUser.id);
    } catch (err) {
      console.error("Failed to issue OTP for assisted registration:", err);
    }
    return {
      user: {
        id: createdUser.id,
        full_name: createdUser.full_name,
        email: createdUser.email,
      },
      attribution: {
        salesman_employee_id: profile.id,
        attribution_method: "assisted_registration" as AttributionMethod,
        verified: false,
        verification_required: true,
      },
    };
  },

  /* ----------------------------- Follow-ups ----------------------------- */
  async listMyFollowups(
    actor: SalesmanActor,
    filters: {
      status?: FollowupStatus;
      customer_id?: string;
      search?: string;
      overdue?: boolean;
      from?: string;
      to?: string;
    },
  ) {
    const profile = await requireCallerSalesman(actor);
    return SalesmanModel.listFollowups({
      salesmanEmployeeId: profile.id,
      customerUserId: filters.customer_id,
      customerSearch: filters.search,
      status: filters.status,
      overdue: filters.overdue,
      from: filters.from,
      to: filters.to,
    });
  },

  async listAllFollowups(filters: {
    salesman_employee_id?: string;
    status?: FollowupStatus;
    customer_id?: string;
    search?: string;
    overdue?: boolean;
    from?: string;
    to?: string;
  }) {
    return SalesmanModel.listFollowups({
      salesmanEmployeeId: filters.salesman_employee_id,
      customerUserId: filters.customer_id,
      customerSearch: filters.search,
      status: filters.status,
      overdue: filters.overdue,
      from: filters.from,
      to: filters.to,
    });
  },

  async createFollowup(
    actor: SalesmanActor,
    input: {
      salesman_employee_id?: string;
      customer_user_id: string;
      order_id?: number | null;
      note: string;
      follow_up_at: string;
      next_follow_up_at?: string | null;
    },
  ): Promise<FollowupRow> {
    let salesmanId: string;
    if (actor.isAdmin) {
      if (!input.salesman_employee_id) {
        throw new AppError("salesman_employee_id is required for admin follow-up creation.", 400);
      }
      const salesman = await assertActiveSalesmanEmployee(input.salesman_employee_id);
      salesmanId = salesman.id;
    } else {
      const profile = await requireCallerSalesman(actor);
      if (input.salesman_employee_id && input.salesman_employee_id !== profile.id) {
        throw new AppError("You can only create follow-ups for your own customers.", 403);
      }
      salesmanId = profile.id;
    }

    const customerRes = await query<{ id: string; role: string }>(
      "SELECT id, role FROM users WHERE id = $1 LIMIT 1",
      [input.customer_user_id],
    );
    const customer = customerRes.rows[0];
    if (!customer || customer.role !== "customer") {
      throw new AppError("Customer not found.", 404);
    }
    const attributionRes = await query<{ salesman_employee_id: string }>(
      `SELECT salesman_employee_id FROM customer_attributions
       WHERE customer_user_id = $1 AND verified_at IS NOT NULL LIMIT 1`,
      [input.customer_user_id],
    );
    if (attributionRes.rows[0]?.salesman_employee_id !== salesmanId) {
      throw new AppError("This customer is not assigned to the selected salesman.", 403);
    }

    if (input.order_id) {
      const orderRes = await query<{
        id: string;
        user_id: string;
        assigned_salesman_employee_id: string | null;
        confirmed_by_employee_id: string | null;
      }>(
        `SELECT id, user_id, assigned_salesman_employee_id, confirmed_by_employee_id
         FROM orders WHERE id = $1 LIMIT 1`,
        [input.order_id],
      );
      const order = orderRes.rows[0];
      if (!order) throw new AppError("Order not found.", 404);
      if (order.user_id !== input.customer_user_id) {
        throw new AppError("Order does not belong to this customer.", 400);
      }
      if (
        (order.assigned_salesman_employee_id && order.assigned_salesman_employee_id !== salesmanId) ||
        (order.confirmed_by_employee_id && order.confirmed_by_employee_id !== salesmanId)
      ) {
        throw new AppError("This order is outside the selected salesman's scope.", 403);
      }
    }

    return SalesmanModel.createFollowup(undefined, {
      salesmanEmployeeId: salesmanId,
      customerUserId: input.customer_user_id,
      orderId: input.order_id ?? null,
      note: input.note,
      followUpAt: input.follow_up_at,
      nextFollowUpAt: input.next_follow_up_at ?? null,
      createdByUserId: actor.userId,
    });
  },

  async updateFollowup(
    actor: SalesmanActor,
    id: number,
    input: {
      note?: string;
      follow_up_at?: string;
      next_follow_up_at?: string | null;
      status?: FollowupStatus;
      outcome?: string | null;
    },
  ): Promise<FollowupRow> {
    const existing = await SalesmanModel.findFollowupById(id);
    if (!existing) throw new AppError("Follow-up not found.", 404);

    if (!actor.isAdmin) {
      const profile = await requireCallerSalesman(actor);
      if (existing.salesman_employee_id !== profile.id) {
        throw new AppError("You can only update your own follow-ups.", 403);
      }
    }

    const nextStatus = input.status ?? existing.status;
    if (nextStatus === "completed") {
      const effectiveOutcome = input.outcome ?? existing.outcome;
      if (!effectiveOutcome || !effectiveOutcome.trim()) {
        throw new AppError("An outcome is required to mark a follow-up as completed.", 400);
      }
    }
    if (input.status === "pending" && existing.status === "completed" && input.outcome === undefined) {
      // Reopening clears stale outcome only when explicitly provided; otherwise keep history.
    }

    // Applying the status change and outcome atomically avoids a completed row
    // with a missing outcome if two requests race.
    await withTransaction(async (client) => {
      const locked = await client.query<{ id: string; status: string }>(
        "SELECT id, status FROM salesman_followups WHERE id = $1 FOR UPDATE",
        [id],
      );
      if (!locked.rows[0]) throw new AppError("Follow-up not found.", 404);
      const sets: string[] = [];
      const values: unknown[] = [id];
      const add = (value: unknown) => {
        values.push(value);
        return `$${values.length}`;
      };
      if (input.note !== undefined) sets.push(`note = ${add(input.note)}`);
      if (input.follow_up_at !== undefined) sets.push(`follow_up_at = ${add(input.follow_up_at)}`);
      if (input.next_follow_up_at !== undefined) {
        sets.push(`next_follow_up_at = ${add(input.next_follow_up_at)}`);
      }
      if (input.outcome !== undefined) sets.push(`outcome = ${add(input.outcome)}`);
      if (input.status !== undefined) {
        sets.push(`status = ${add(input.status)}`);
        if (input.status === "completed") {
          sets.push("completed_at = COALESCE(completed_at, NOW())");
          sets.push(`completed_by_user_id = COALESCE(completed_by_user_id, ${add(actor.userId)})`);
        } else {
          sets.push("completed_at = NULL");
          sets.push("completed_by_user_id = NULL");
        }
      }
      if (!sets.length) return;
      sets.push("updated_at = NOW()");
      await client.query(
        `UPDATE salesman_followups SET ${sets.join(", ")} WHERE id = $1`,
        values,
      );
    });

    const updated = await SalesmanModel.findFollowupById(id);
    if (!updated) throw new AppError("Follow-up not found.", 404);
    return updated;
  },

  /* ---------------------------- Performance ---------------------------- */
  async computeMetrics(employeeId: string, filter?: { from?: string; to?: string }) {
    const { from, to } = resolvePeriod(filter?.from, filter?.to);
    const settings = await SalesmanModel.getPerformanceSettings();

    const [
      onboardRes,
      bookRes,
      orderRes,
      followRes,
      attendanceData,
    ] = await Promise.all([
      query<{
        customer_user_id: string;
        full_name: string;
        email: string;
        phone: string | null;
        attribution_method: string;
        attributed_at: string;
        verified_at: string;
        registered_at: string;
      }>(
        `SELECT ca.customer_user_id, u.full_name, u.email, u.phone,
                ca.attribution_method, ca.attributed_at, ca.verified_at,
                u.created_at AS registered_at
         FROM customer_attributions ca
         JOIN users u ON u.id = ca.customer_user_id
         WHERE ca.salesman_employee_id = $1
           AND ca.verified_at IS NOT NULL
           AND u.role = 'customer'
           AND (ca.verified_at AT TIME ZONE 'Asia/Dhaka')::date BETWEEN $2::date AND $3::date
         ORDER BY ca.verified_at DESC`,
        [employeeId, from, to],
      ),
      query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM customer_attributions ca
         JOIN users u ON u.id = ca.customer_user_id
         WHERE ca.salesman_employee_id = $1
           AND ca.verified_at IS NOT NULL
           AND u.role = 'customer'
           AND (ca.verified_at AT TIME ZONE 'Asia/Dhaka')::date <= $2::date`,
        [employeeId, to],
      ),
      query<{
        assigned_orders: number;
        confirmed_orders: number;
        pending_orders: number;
        cancelled_orders: number;
        shipped_orders: number;
        delivered_orders: number;
        confirmed_from_queue: number;
      }>(
        `WITH period_orders AS (
           SELECT * FROM orders
           WHERE (created_at AT TIME ZONE 'Asia/Dhaka')::date BETWEEN $2::date AND $3::date
         ),
         relevant AS (
           SELECT * FROM period_orders
           WHERE assigned_salesman_employee_id = $1 OR confirmed_by_employee_id = $1
         )
         SELECT
           (SELECT COUNT(DISTINCT id)::int FROM period_orders
             WHERE assigned_salesman_employee_id = $1) AS assigned_orders,
           COUNT(DISTINCT id) FILTER (WHERE confirmed_by_employee_id = $1)::int AS confirmed_orders,
           COUNT(DISTINCT id) FILTER (
             WHERE status = 'pending' AND assigned_salesman_employee_id = $1
               AND confirmed_by_employee_id IS NULL
           )::int AS pending_orders,
           COUNT(DISTINCT id) FILTER (
             WHERE status = 'cancelled' AND assigned_salesman_employee_id = $1
               AND confirmed_by_employee_id IS NULL
           )::int AS cancelled_orders,
           COUNT(DISTINCT id) FILTER (
             WHERE status = 'shipped' AND confirmed_by_employee_id = $1
           )::int AS shipped_orders,
           COUNT(DISTINCT id) FILTER (
             WHERE status = 'delivered' AND confirmed_by_employee_id = $1
           )::int AS delivered_orders,
           COUNT(DISTINCT id) FILTER (
             WHERE confirmed_by_employee_id = $1
               AND NOT EXISTS (
                 SELECT 1 FROM order_assignment_history h
                 WHERE h.order_id = relevant.id
                   AND h.to_salesman_employee_id = $1
                   AND h.created_at <= relevant.confirmed_at
                   AND h.id = (
                     SELECT h2.id FROM order_assignment_history h2
                     WHERE h2.order_id = relevant.id
                       AND h2.created_at <= relevant.confirmed_at
                     ORDER BY h2.created_at DESC, h2.id DESC
                     LIMIT 1
                   )
               )
           )::int AS confirmed_from_queue
         FROM relevant`,
        [employeeId, from, to],
      ),
      query<{
        total_in_period: number;
        completed: number;
        pending: number;
        overdue: number;
        completed_all_time: number;
        last_follow_up_at: string | null;
      }>(
        `SELECT
           COUNT(*) FILTER (
             WHERE (follow_up_at AT TIME ZONE 'Asia/Dhaka')::date BETWEEN $2::date AND $3::date
           )::int AS total_in_period,
           COUNT(*) FILTER (
             WHERE status = 'completed'
               AND (follow_up_at AT TIME ZONE 'Asia/Dhaka')::date BETWEEN $2::date AND $3::date
           )::int AS completed,
           COUNT(*) FILTER (
             WHERE status = 'pending'
               AND (follow_up_at AT TIME ZONE 'Asia/Dhaka')::date BETWEEN $2::date AND $3::date
           )::int AS pending,
           COUNT(*) FILTER (
             WHERE status = 'pending' AND follow_up_at < NOW()
               AND (follow_up_at AT TIME ZONE 'Asia/Dhaka')::date BETWEEN $2::date AND $3::date
           )::int AS overdue,
           COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_all_time,
           MAX(follow_up_at) FILTER (
             WHERE (follow_up_at AT TIME ZONE 'Asia/Dhaka')::date BETWEEN $2::date AND $3::date
           )::text AS last_follow_up_at
         FROM salesman_followups
         WHERE salesman_employee_id = $1`,
        [employeeId, from, to],
      ),
      HrmInsightsService.getEmployeePerformance(employeeId, { from, to }).catch(() => null),
    ]);

    const newCustomers = onboardRes.rows.length;
    const methodCounts = onboardRes.rows.reduce<Record<string, number>>((acc, row) => {
      acc[row.attribution_method] = (acc[row.attribution_method] ?? 0) + 1;
      return acc;
    }, {});

    const ordRow = orderRes.rows[0];
    const confirmed = Number(ordRow?.confirmed_orders ?? 0);
    const pendingOrders = Number(ordRow?.pending_orders ?? 0);
    const cancelledOrders = Number(ordRow?.cancelled_orders ?? 0);
    const handledDenominator = confirmed + pendingOrders + cancelledOrders;
    const confirmationRate =
      handledDenominator > 0 ? round2((confirmed / handledDenominator) * 100) : 0;
    const confirmation: ConfirmationMetrics = {
      assigned_orders: Number(ordRow?.assigned_orders ?? 0),
      confirmed_orders: confirmed,
      pending_orders: pendingOrders,
      cancelled_orders: cancelledOrders,
      shipped_orders: Number(ordRow?.shipped_orders ?? 0),
      delivered_orders: Number(ordRow?.delivered_orders ?? 0),
      confirmed_from_queue: Number(ordRow?.confirmed_from_queue ?? 0),
      confirmation_rate: confirmationRate,
    };

    const fRow = followRes.rows[0];
    const followCompleted = Number(fRow?.completed ?? 0);
    const followPending = Number(fRow?.pending ?? 0);
    const followTotal = Number(fRow?.total_in_period ?? 0);
    const followups: FollowupMetrics = {
      assigned_customers: Number(bookRes.rows[0]?.count ?? 0),
      total_in_period: followTotal,
      completed: followCompleted,
      pending: followPending,
      overdue: Number(fRow?.overdue ?? 0),
      completion_rate:
        followCompleted + followPending > 0
          ? round2((followCompleted / (followCompleted + followPending)) * 100)
          : 0,
      last_follow_up_at: fRow?.last_follow_up_at ?? null,
      completed_all_time: Number(fRow?.completed_all_time ?? 0),
    };

    const perfRow = attendanceData?.performance ?? null;
    const attendance = perfRow
      ? {
          source: "hrm" as const,
          scheduled_days: perfRow.scheduled_days,
          present_days: perfRow.present_days,
          late_days: perfRow.late_days,
          early_leave_days: perfRow.early_leave_days,
          half_days: perfRow.half_days,
          absent_days: perfRow.absent_days,
          approved_leave_days: perfRow.approved_leave_days,
          worked_minutes: perfRow.worked_minutes,
          worked_hours: round2(perfRow.worked_minutes / 60),
          overtime_minutes: perfRow.overtime_minutes,
          total_late_minutes: perfRow.total_late_minutes,
          total_early_minutes: perfRow.total_early_minutes,
          attendance_rate: perfRow.breakdown.attendance_rate,
          punctuality_rate: perfRow.breakdown.punctuality_rate,
          compliance_rate: perfRow.breakdown.punctuality_rate,
          score: perfRow.score,
        }
      : {
          source: "hrm" as const,
          scheduled_days: 0,
          present_days: 0,
          late_days: 0,
          early_leave_days: 0,
          half_days: 0,
          absent_days: 0,
          approved_leave_days: 0,
          worked_minutes: 0,
          worked_hours: 0,
          overtime_minutes: 0,
          total_late_minutes: 0,
          total_early_minutes: 0,
          attendance_rate: 0,
          punctuality_rate: 0,
          compliance_rate: 0,
          score: 0,
        };

    const onboardingScore =
      settings.onboarding_target > 0
        ? Math.min(100, round2((newCustomers / settings.onboarding_target) * 100))
        : 0;
    const onboarding = {
      new_customers: newCustomers,
      onboarded_customers: onboardRes.rows.map((r) => ({
        customer_user_id: r.customer_user_id,
        full_name: r.full_name,
        email: r.email,
        phone: r.phone,
        attribution_method: r.attribution_method,
        attributed_at: r.attributed_at,
        verified_at: r.verified_at,
        registered_at: r.registered_at,
      })),
      by_method: {
        referral_link: methodCounts.referral_link ?? 0,
        assisted_registration: methodCounts.assisted_registration ?? 0,
      },
      total_attributed_customers: Number(bookRes.rows[0]?.count ?? 0),
      target: settings.onboarding_target,
      score: onboardingScore,
    };

    const weightsRaw = {
      onboarding: settings.onboarding_weight,
      confirmation: settings.confirmation_weight,
      followup: settings.followup_weight,
      attendance: settings.attendance_weight,
    };
    const weightTotal = Object.values(weightsRaw).reduce((sum, w) => sum + w, 0);
    const weights =
      weightTotal > 0
        ? {
            onboarding: round2((weightsRaw.onboarding / weightTotal) * 100) / 100,
            confirmation: round2((weightsRaw.confirmation / weightTotal) * 100) / 100,
            followup: round2((weightsRaw.followup / weightTotal) * 100) / 100,
            attendance: round2((weightsRaw.attendance / weightTotal) * 100) / 100,
          }
        : { onboarding: 0.25, confirmation: 0.25, followup: 0.25, attendance: 0.25 };
    // Use exact ratios for the score (avoids rounding drift from display weights).
    const overallScore =
      weightTotal > 0
        ? round2(
            (onboardingScore * weightsRaw.onboarding +
              confirmationRate * weightsRaw.confirmation +
              followups.completion_rate * weightsRaw.followup +
              attendance.score * weightsRaw.attendance) /
              weightTotal,
          )
        : 0;

    return {
      period: { from, to },
      onboarding,
      orders: confirmation,
      followups,
      attendance,
      scoring: {
        weights,
        configured_weights: weightsRaw,
        onboarding_target: settings.onboarding_target,
        updated_at: settings.updated_at ?? null,
        updated_by: settings.updated_by ?? null,
        components: {
          onboarding_score: onboardingScore,
          confirmation_score: confirmationRate,
          followup_score: followups.completion_rate,
          attendance_score: attendance.score,
        },
        formula: FORMULA_TEXT,
        definitions: {
          onboarding_score:
            "min(100, verified new customers attributed in period / onboarding_target × 100)",
          confirmation_rate:
            "confirmed_orders / (confirmed_orders + pending_orders + cancelled_orders) × 100 where confirmed = orders confirmed by the salesman in period, pending/cancelled = orders assigned to the salesman in period that were never confirmed and are pending/cancelled",
          followup_score:
            "completed follow-ups / (completed + pending follow-ups scheduled in period) × 100",
          attendance_score:
            "Existing HRM performance score for the same period (attendance, punctuality and overtime from employee_schedules, attendance_records and approved leave).",
        },
      },
      overall_score: overallScore,
    };
  },

  async getMyPerformance(actor: SalesmanActor, filter?: { from?: string; to?: string }) {
    const profile = await requireCallerSalesman(actor);
    const metrics = await this.computeMetrics(profile.id, filter);
    return {
      salesman: {
        id: profile.id,
        full_name: profile.full_name,
        email: profile.email,
        employee_code: profile.employee_code,
        referral_code: profile.salesman_referral_code,
      },
      ...metrics,
    };
  },

  async getMyDashboard(actor: SalesmanActor, filter?: { from?: string; to?: string }) {
    const profile = await requireCallerSalesman(actor);
    const metrics = await this.computeMetrics(profile.id, filter);

    const [statusRes, followupRes] = await Promise.all([
      query<{ status: string; count: number }>(
        `SELECT status, COUNT(*)::int AS count
         FROM orders
         WHERE assigned_salesman_employee_id = $1 OR confirmed_by_employee_id = $1
         GROUP BY status`,
        [profile.id],
      ),
      SalesmanModel.listFollowups({ salesmanEmployeeId: profile.id, limit: 5 }),
    ]);
    const orderStatusCounts: Record<string, number> = {
      pending: 0,
      confirmed: 0,
      shipped: 0,
      delivered: 0,
      cancelled: 0,
    };
    for (const row of statusRes.rows) {
      orderStatusCounts[row.status] = Number(row.count);
    }
    const [customers, recentOrders] = await Promise.all([
      SalesmanModel.listAttributedCustomers({
        salesmanEmployeeId: profile.id,
        verifiedOnly: true,
        limit: 5,
      }),
      query<Record<string, unknown>>(
        `SELECT o.*, u.full_name AS user_full_name, u.email AS user_email
         FROM orders o LEFT JOIN users u ON u.id = o.user_id
         WHERE o.assigned_salesman_employee_id = $1 OR o.confirmed_by_employee_id = $1
         ORDER BY o.created_at DESC LIMIT 5`,
        [profile.id],
      ),
    ]);
    return {
      profile,
      referral_code: profile.salesman_referral_code,
      referral_link_path: profile.salesman_referral_code
        ? `/register?ref=${encodeURIComponent(profile.salesman_referral_code)}`
        : null,
      period: metrics.period,
      metrics,
      overall_score: metrics.overall_score,
      order_status_counts: orderStatusCounts,
      recent_followups: followupRes,
      recent_customers: customers,
      recent_orders: recentOrders.rows.map((r) => ({
        ...r,
        id: Number(r.id),
        total: Number(r.total),
      })),
    };
  },

  async getLeaderboard(filter?: { from?: string; to?: string }) {
    const { from, to } = resolvePeriod(filter?.from, filter?.to);
    const salesmen = await SalesmanModel.listSalesmen();
    const rows = await Promise.all(
      salesmen.map(async (salesman) => {
        const metrics = await this.computeMetrics(salesman.id, { from, to });
        return {
          salesman: {
            id: salesman.id,
            user_id: salesman.user_id,
            full_name: salesman.full_name,
            email: salesman.email,
            employee_code: salesman.employee_code,
            designation: salesman.designation,
            department: salesman.department,
            status: salesman.status,
            referral_code: salesman.salesman_referral_code,
          },
          overall_score: metrics.overall_score,
          onboarding: {
            new_customers: metrics.onboarding.new_customers,
            target: metrics.onboarding.target,
            score: metrics.onboarding.score,
          },
          orders: metrics.orders,
          followups: metrics.followups,
          attendance: {
            scheduled_days: metrics.attendance.scheduled_days,
            present_days: metrics.attendance.present_days,
            late_days: metrics.attendance.late_days,
            absent_days: metrics.attendance.absent_days,
            attendance_rate: metrics.attendance.attendance_rate,
            punctuality_rate: metrics.attendance.punctuality_rate,
            score: metrics.attendance.score,
          },
          scoring: metrics.scoring,
        };
      }),
    );
    rows.sort((a, b) => {
      if (b.overall_score !== a.overall_score) return b.overall_score - a.overall_score;
      if (b.orders.confirmed_orders !== a.orders.confirmed_orders) {
        return b.orders.confirmed_orders - a.orders.confirmed_orders;
      }
      return a.salesman.full_name.localeCompare(b.salesman.full_name);
    });
    rows.forEach((row, index) => {
      (row as typeof row & { rank: number }).rank = index + 1;
    });
    const settings = await SalesmanModel.getPerformanceSettings();
    const average =
      rows.length > 0
        ? round2(rows.reduce((s, r) => s + r.overall_score, 0) / rows.length)
        : 0;
    return {
      period: { from, to },
      total_salesmen: rows.length,
      average_score: average,
      scoring: {
        configured_weights: {
          onboarding: settings.onboarding_weight,
          confirmation: settings.confirmation_weight,
          followup: settings.followup_weight,
          attendance: settings.attendance_weight,
        },
        onboarding_target: settings.onboarding_target,
        updated_at: settings.updated_at ?? null,
        formula: FORMULA_TEXT,
      },
      leaderboard: rows,
    };
  },

  async getSalesmanDetail(employeeId: string, filter?: { from?: string; to?: string }) {
    const profile = await assertActiveSalesmanEmployee(employeeId);
    const metrics = await this.computeMetrics(profile.id, filter);
    const [customers, followups] = await Promise.all([
      SalesmanModel.listAttributedCustomers({
        salesmanEmployeeId: profile.id,
        includeUnverified: true,
        limit: 50,
      }),
      SalesmanModel.listFollowups({ salesmanEmployeeId: profile.id, limit: 20 }),
    ]);
    return {
      salesman: profile,
      referral_link_path: profile.salesman_referral_code
        ? `/register?ref=${encodeURIComponent(profile.salesman_referral_code)}`
        : null,
      ...metrics,
      recent_customers: customers,
      recent_followups: followups,
    };
  },

  async getPerformanceSettings(): Promise<SalesmanPerformanceSettings> {
    return SalesmanModel.getPerformanceSettings();
  },

  async updatePerformanceSettings(
    input: {
      onboarding_weight: number;
      confirmation_weight: number;
      followup_weight: number;
      attendance_weight: number;
      onboarding_target: number;
    },
    actorUserId: string,
  ): Promise<SalesmanPerformanceSettings> {
    const total =
      input.onboarding_weight +
      input.confirmation_weight +
      input.followup_weight +
      input.attendance_weight;
    if (Math.abs(total - 1) > 0.001) {
      throw new AppError("The four scoring weights must sum to 1.", 400);
    }
    return SalesmanModel.updatePerformanceSettings(input, actorUserId);
  },
};

export type { CustomerAttributionRow };
