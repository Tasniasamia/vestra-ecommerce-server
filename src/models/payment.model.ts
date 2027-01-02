import { query } from "../config/db";
import { QueryBuilder } from "../utils/query-builder";

export type PaymentStatus = "pending" | "success" | "failed" | "cancelled";

export interface PaymentRecord {
  id: number;
  order_id: number;
  user_id: string;
  amount: number;
  currency: string;
  reason: string;
  payment_method: string;
  status: PaymentStatus;
  transaction_id: string;
  gateway_session_id: string;
  checkout_url: string;
  gateway_response: string;
  paid_at: string | null;
  created_at: string;
  updated_at: string;

  // Joined (orders / users) — optional, present on relation queries
  order_number?: string;
  order_status?: string;
  order_payment_status?: string;
  order_payment_method_code?: string;
  order_total?: number;
  order_currency?: string;
  customer_name?: string;
  customer_email?: string;
  customer_phone?: string;
  user_full_name?: string;
  user_email?: string;
  user_role?: string;
  user_phone?: string | null;
}

export interface PaymentOrderInfo {
  id: number;
  order_number: string;
  status: string;
  payment_status: string;
  payment_method_code: string;
  total: number;
  currency: string;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
}

export interface PaymentUserInfo {
  id: string;
  full_name: string;
  email: string;
  role: string;
  phone: string | null;
}

export interface PaymentResponse {
  id: number;
  order_id: number;
  user_id: string;
  amount: number;
  currency: string;
  reason: string;
  payment_method: string;
  status: PaymentStatus;
  transaction_id: string;
  gateway_session_id: string;
  checkout_url: string;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
  order: PaymentOrderInfo | null;
  user_info: PaymentUserInfo | null;
}

export interface PaymentAmountRow {
  status: string;
  currency: string;
  total: number;
  count: number;
}

export interface PaymentListFilters {
  userId?: string;
  orderId?: number;
  status?: string;
  paymentMethod?: string;
  currency?: string;
  search?: string;
  page: number;
  limit: number;
  sortBy?: string;
  sortDir?: "asc" | "desc";
  minAmount?: number;
  maxAmount?: number;
  fromDate?: string;
  toDate?: string;
}

/**
 * Normalise payment row statuses and derive the effective status for COD payments
 * (COD settles only when its order is delivered, and cancels with the order).
 * Expects `payments p LEFT JOIN orders o`.
 */
const NORMALIZED_PAYMENT_STATUS_SQL = `
  CASE lower(COALESCE(p.status, ''))
    WHEN 'success' THEN 'success'
    WHEN 'paid' THEN 'success'
    WHEN 'completed' THEN 'success'
    WHEN 'failed' THEN 'failed'
    WHEN 'cancelled' THEN 'cancelled'
    WHEN 'canceled' THEN 'cancelled'
    WHEN 'cancel' THEN 'cancelled'
    ELSE 'pending'
  END
`;

const EFFECTIVE_PAYMENT_STATUS_SQL = `
  CASE
    WHEN lower(COALESCE(NULLIF(p.payment_method, ''), o.payment_method_code, ''))
         IN ('cod', 'cash_on_delivery', 'cash-on-delivery', 'cashondelivery') THEN
      CASE
        WHEN lower(COALESCE(o.status, '')) IN ('delivered', 'completed') THEN 'success'
        WHEN lower(COALESCE(p.status, '')) = 'failed' THEN 'failed'
        WHEN lower(COALESCE(p.status, '')) IN ('cancelled', 'canceled', 'cancel') THEN 'cancelled'
        WHEN lower(COALESCE(o.status, '')) IN ('cancelled', 'canceled', 'failed') THEN 'cancelled'
        ELSE 'pending'
      END
    ELSE ${NORMALIZED_PAYMENT_STATUS_SQL}
  END
`;

const BASE_SELECT = `
  SELECT p.*,
         o.order_number,
         o.status AS order_status,
         o.payment_status AS order_payment_status,
         o.payment_method_code AS order_payment_method_code,
         o.total AS order_total,
         o.currency AS order_currency,
         o.customer_name,
         o.customer_email,
         o.customer_phone,
         u.full_name AS user_full_name,
         u.email AS user_email,
         u.role AS user_role,
         u.phone AS user_phone
  FROM payments p
  LEFT JOIN orders o ON o.id = p.order_id
  LEFT JOIN users u ON u.id = p.user_id
`;

function mapPayment(row: PaymentRecord): PaymentRecord {
  return {
    ...row,
    id: Number(row.id),
    order_id: Number(row.order_id),
    amount: Number(row.amount),
    gateway_session_id: row.gateway_session_id ?? "",
    checkout_url: row.checkout_url ?? "",
    gateway_response: row.gateway_response ?? "",
    ...(row.order_total !== undefined && row.order_total !== null
      ? { order_total: Number(row.order_total) }
      : {}),
  };
}

export function toPaymentResponse(p: PaymentRecord): PaymentResponse {
  return {
    id: Number(p.id),
    order_id: Number(p.order_id),
    user_id: p.user_id,
    amount: Number(p.amount),
    currency: p.currency,
    reason: p.reason,
    payment_method: p.payment_method,
    status: p.status,
    transaction_id: p.transaction_id,
    gateway_session_id: p.gateway_session_id ?? "",
    checkout_url: p.checkout_url ?? "",
    paid_at: p.paid_at,
    created_at: p.created_at,
    updated_at: p.updated_at,
    order:
      p.order_number !== undefined && p.order_number !== null
        ? {
            id: Number(p.order_id),
            order_number: p.order_number,
            status: p.order_status ?? "",
            payment_status: p.order_payment_status ?? "",
            payment_method_code: p.order_payment_method_code ?? p.payment_method ?? "",
            total: Number(p.order_total ?? 0),
            currency: p.order_currency ?? "",
            customer_name: p.customer_name ?? "",
            customer_email: p.customer_email ?? "",
            customer_phone: p.customer_phone ?? "",
          }
        : null,
    user_info:
      p.user_email !== undefined || p.user_full_name !== undefined
        ? {
            id: p.user_id,
            full_name: p.user_full_name ?? "",
            email: p.user_email ?? "",
            role: p.user_role ?? "",
            phone: p.user_phone ?? null,
          }
        : null,
  };
}

export const PaymentModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS payments (
        id                 BIGSERIAL PRIMARY KEY,
        order_id           BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        user_id            UUID NOT NULL,
        amount             DOUBLE PRECISION NOT NULL DEFAULT 0,
        currency           VARCHAR(10) NOT NULL DEFAULT 'USD',
        reason             VARCHAR(255) NOT NULL DEFAULT '',
        payment_method     VARCHAR(32) NOT NULL,
        status             VARCHAR(20) NOT NULL DEFAULT 'pending',
        transaction_id     VARCHAR(80) NOT NULL UNIQUE,
        gateway_session_id VARCHAR(255) NOT NULL DEFAULT '',
        checkout_url       TEXT NOT NULL DEFAULT '',
        gateway_response   TEXT NOT NULL DEFAULT '',
        paid_at            TIMESTAMPTZ,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_payments_order ON payments(order_id);
      CREATE INDEX IF NOT EXISTS idx_payments_user ON payments(user_id);
      CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status);
      CREATE INDEX IF NOT EXISTS idx_payments_session ON payments(gateway_session_id);
      CREATE INDEX IF NOT EXISTS idx_payments_transaction ON payments(transaction_id);

      -- Backfill a payment row for every order that predates payment tracking (e.g. COD orders,
      -- orders whose gateway session failed before an attempt row was created).
      INSERT INTO payments (
        order_id, user_id, amount, currency, reason, payment_method, status,
        transaction_id, gateway_session_id, checkout_url, gateway_response,
        paid_at, created_at, updated_at
      )
      SELECT
        o.id,
        o.user_id,
        o.total,
        COALESCE(NULLIF(o.currency, ''), 'USD'),
        'Order ' || o.order_number,
        CASE
          WHEN COALESCE(o.payment_method_code, '') <> '' THEN lower(o.payment_method_code)
          ELSE 'manual'
        END,
        CASE
          WHEN lower(o.payment_status) IN ('pending', 'success', 'failed', 'cancelled')
            THEN lower(o.payment_status)
          WHEN lower(o.status) = 'cancelled' THEN 'cancelled'
          ELSE 'pending'
        END,
        CASE
          WHEN COALESCE(o.transaction_id, '') <> '' THEN o.transaction_id
          ELSE 'ORDER-' || o.order_number
        END,
        COALESCE(o.gateway_session_id, ''),
        COALESCE(o.checkout_url, ''),
        '',
        o.paid_at,
        o.created_at,
        o.updated_at
      FROM orders o
      WHERE NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id)
      ON CONFLICT (transaction_id) DO NOTHING;

      -- Keep COD payment attempts in sync with the order's effective payment status.
      UPDATE payments p
         SET status = CASE
               WHEN lower(o.payment_status) IN ('pending', 'success', 'failed', 'cancelled')
                 THEN lower(o.payment_status)
               ELSE p.status
             END,
             paid_at = CASE
               WHEN lower(o.payment_status) = 'success' THEN COALESCE(p.paid_at, o.paid_at, NOW())
               ELSE NULL
             END,
             updated_at = NOW()
        FROM orders o
       WHERE p.order_id = o.id
         AND lower(p.payment_method) = 'cod'
         AND (
           p.status <> CASE
             WHEN lower(o.payment_status) IN ('pending', 'success', 'failed', 'cancelled')
               THEN lower(o.payment_status)
             ELSE p.status
           END
           OR (lower(o.payment_status) = 'success' AND p.paid_at IS NULL)
           OR (lower(o.payment_status) <> 'success' AND p.paid_at IS NOT NULL)
         );
    `);
  },

  async create(input: {
    orderId: number;
    userId: string;
    amount: number;
    currency: string;
    reason: string;
    paymentMethod: string;
    status?: PaymentStatus;
    transactionId: string;
    gatewaySessionId?: string;
    checkoutUrl?: string;
    gatewayResponse?: string;
  }): Promise<PaymentRecord> {
    const { rows } = await query<PaymentRecord>(
      `INSERT INTO payments (
         order_id, user_id, amount, currency, reason, payment_method,
         status, transaction_id, gateway_session_id, checkout_url, gateway_response
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        input.orderId,
        input.userId,
        input.amount,
        input.currency,
        input.reason,
        input.paymentMethod,
        input.status ?? "pending",
        input.transactionId,
        input.gatewaySessionId ?? "",
        input.checkoutUrl ?? "",
        input.gatewayResponse ?? "",
      ],
    );
    return mapPayment(rows[0]);
  },

  async update(
    id: number,
    input: {
      status?: PaymentStatus;
      transactionId?: string;
      gatewaySessionId?: string;
      checkoutUrl?: string;
      gatewayResponse?: string;
      paidAt?: string | Date | null;
    },
  ): Promise<PaymentRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [id];
    let idx = 2;
    const push = (col: string, val: unknown) => {
      fields.push(`${col} = $${idx++}`);
      values.push(val);
    };

    if (input.status !== undefined) push("status", input.status);
    if (input.transactionId !== undefined) push("transaction_id", input.transactionId);
    if (input.gatewaySessionId !== undefined) push("gateway_session_id", input.gatewaySessionId);
    if (input.checkoutUrl !== undefined) push("checkout_url", input.checkoutUrl);
    if (input.gatewayResponse !== undefined) push("gateway_response", input.gatewayResponse);
    if (input.paidAt !== undefined) push("paid_at", input.paidAt);

    if (fields.length === 0) return this.findById(id);
    fields.push("updated_at = NOW()");

    const { rows } = await query<PaymentRecord>(
      `UPDATE payments SET ${fields.join(", ")} WHERE id = $1 RETURNING *`,
      values,
    );
    return rows[0] ? mapPayment(rows[0]) : null;
  },

  async findById(id: number): Promise<PaymentRecord | null> {
    const { rows } = await query<PaymentRecord>(
      `${BASE_SELECT} WHERE p.id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ? mapPayment(rows[0]) : null;
  },

  async findByTransactionId(transactionId: string): Promise<PaymentRecord | null> {
    const { rows } = await query<PaymentRecord>(
      `${BASE_SELECT} WHERE p.transaction_id = $1 LIMIT 1`,
      [transactionId],
    );
    return rows[0] ? mapPayment(rows[0]) : null;
  },

  async findBySessionId(sessionId: string): Promise<PaymentRecord | null> {
    if (!sessionId) return null;
    const { rows } = await query<PaymentRecord>(
      `${BASE_SELECT} WHERE p.gateway_session_id = $1 ORDER BY p.created_at DESC LIMIT 1`,
      [sessionId],
    );
    return rows[0] ? mapPayment(rows[0]) : null;
  },

  async findByOrderId(orderId: number): Promise<PaymentRecord | null> {
    const { rows } = await query<PaymentRecord>(
      `${BASE_SELECT} WHERE p.order_id = $1 ORDER BY p.created_at DESC LIMIT 1`,
      [orderId],
    );
    return rows[0] ? mapPayment(rows[0]) : null;
  },

  async listByUser(userId: string): Promise<PaymentRecord[]> {
    const { rows } = await query<PaymentRecord>(
      `${BASE_SELECT} WHERE p.user_id = $1 ORDER BY p.created_at DESC`,
      [userId],
    );
    return rows.map(mapPayment);
  },

  async list(filters: PaymentListFilters): Promise<{ items: PaymentRecord[]; total: number }> {
    const rawSortBy = (filters.sortBy ?? "created_at").trim();
    const sortBy = rawSortBy.includes(".") ? rawSortBy : `p.${rawSortBy}`;

    const qb = QueryBuilder.fromParams(
      {
        page: filters.page,
        limit: filters.limit,
        search: filters.search,
        sortBy,
        sortDir: filters.sortDir,
        minPrice: filters.minAmount,
        maxPrice: filters.maxAmount,
        fromDate: filters.fromDate,
        toDate: filters.toDate,
      },
      {
        defaultSortBy: "p.created_at",
        defaultSortDir: "desc",
        allowedSortFields: [
          "p.created_at",
          "p.updated_at",
          "p.amount",
          "p.status",
          "p.payment_method",
          "p.paid_at",
          "p.transaction_id",
          "p.currency",
          "p.id",
        ],
      },
    );

    qb.exact("p.user_id", filters.userId);
    qb.exact("p.order_id", filters.orderId);
    if (filters.status) {
      const raw = filters.status.trim().toLowerCase();
      const status =
        raw === "success" || raw === "paid" || raw === "completed"
          ? "success"
          : raw === "cancelled" || raw === "canceled" || raw === "cancel"
            ? "cancelled"
            : raw === "pending" || raw === "unpaid" || raw === "awaiting_payment"
              ? "pending"
              : raw;
      qb.where(`${EFFECTIVE_PAYMENT_STATUS_SQL} = ?`, status);
    }
    if (filters.paymentMethod) {
      const rawMethod = filters.paymentMethod.trim().toLowerCase();
      const method = ["cash_on_delivery", "cash-on-delivery", "cashondelivery"].includes(rawMethod)
        ? "cod"
        : rawMethod;
      qb.where(
        `lower(COALESCE(NULLIF(p.payment_method, ''), o.payment_method_code, '')) = ?`,
        method,
      );
    }
    qb.exactILike("p.currency", filters.currency);
    qb.priceRange("p.amount");
    qb.dateRange("p.created_at");
    qb.search([
      "p.transaction_id",
      "p.status",
      "p.payment_method",
      "p.currency",
      "p.reason",
      "o.order_number",
      "o.customer_name",
      "o.customer_email",
      "u.full_name",
      "u.email",
    ]);

    const built = qb.build();

    const countResult = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM payments p
       LEFT JOIN orders o ON o.id = p.order_id
       LEFT JOIN users u ON u.id = p.user_id
       ${built.where}`,
      built.values,
    );
    const total = Number(countResult.rows[0]?.count ?? 0);

    const { rows } = await query<PaymentRecord>(
      `${BASE_SELECT}
       ${built.where}
       ${built.orderClause}
       ${built.limitClause}`,
      built.valuesWithPagination,
    );

    return { items: rows.map(mapPayment), total };
  },

  async revenueByMonth(): Promise<
    Array<{ year: number; month: number; currency: string; total: number }>
  > {
    const timestamp = "COALESCE(p.paid_at, p.created_at)";
    const { rows } = await query<{
      year: number;
      month: number;
      currency: string;
      total: string | number;
    }>(
      `SELECT EXTRACT(YEAR FROM (${timestamp} AT TIME ZONE 'Asia/Dhaka'))::int AS year,
              EXTRACT(MONTH FROM (${timestamp} AT TIME ZONE 'Asia/Dhaka'))::int AS month,
              UPPER(COALESCE(NULLIF(p.currency, ''), o.currency, 'BDT')) AS currency,
              COALESCE(SUM(p.amount), 0) AS total
       FROM payments p
       LEFT JOIN orders o ON o.id = p.order_id
       WHERE (${EFFECTIVE_PAYMENT_STATUS_SQL}) = 'success'
       GROUP BY 1, 2, 3
       ORDER BY 1 DESC, 2 ASC`,
    );
    return rows.map((r) => ({
      year: Number(r.year),
      month: Number(r.month),
      currency: r.currency,
      total: Number(r.total),
    }));
  },

  async aggregate(filters?: { userId?: string; orderId?: number }): Promise<PaymentAmountRow[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    if (filters?.userId) {
      conditions.push(`p.user_id = $${values.length + 1}`);
      values.push(filters.userId);
    }
    if (filters?.orderId) {
      conditions.push(`p.order_id = $${values.length + 1}`);
      values.push(filters.orderId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const { rows } = await query<{
      status: string;
      currency: string;
      total: string | number;
      count: string | number;
    }>(
      `SELECT ${EFFECTIVE_PAYMENT_STATUS_SQL} AS status,
              p.currency,
              COALESCE(SUM(p.amount), 0) AS total,
              COUNT(*) AS count
       FROM payments p
       LEFT JOIN orders o ON o.id = p.order_id
       ${where}
       GROUP BY 1, p.currency`,
      values,
    );
    return rows.map((r) => ({
      status: r.status,
      currency: r.currency,
      total: Number(r.total),
      count: Number(r.count),
    }));
  },
};
