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

const BASE_SELECT = `
  SELECT p.*,
         o.order_number,
         o.status AS order_status,
         o.payment_status AS order_payment_status,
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
    qb.exactILike("p.status", filters.status);
    qb.exactILike("p.payment_method", filters.paymentMethod);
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

  async aggregate(filters?: { userId?: string; orderId?: number }): Promise<PaymentAmountRow[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    if (filters?.userId) {
      conditions.push(`user_id = $${values.length + 1}`);
      values.push(filters.userId);
    }
    if (filters?.orderId) {
      conditions.push(`order_id = $${values.length + 1}`);
      values.push(filters.orderId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const { rows } = await query<{ status: string; currency: string; total: string | number }>(
      `SELECT status, currency, COALESCE(SUM(amount), 0) AS total
       FROM payments
       ${where}
       GROUP BY status, currency`,
      values,
    );
    return rows.map((r) => ({
      status: r.status,
      currency: r.currency,
      total: Number(r.total),
    }));
  },
};
