import { query } from "../config/db";
import type { LocalizedString } from "./translation.model";
import type { PaymentMethodCode } from "./payment-method.model";

export type OrderStatus = "placed" | "shipped" | "delivered" | "cancelled";

export type PaymentStatus = "pending" | "success" | "failed" | "cancelled";

export type AdminOrderActionStatus = "shipped" | "delivered" | "cancelled";

export interface AdminOrderRecord extends OrderRecord {
  user_full_name?: string | null;
  user_email?: string | null;
  user_phone?: string | null;
  user_role?: string | null;
  item_count?: number;
}

export interface OrderListFilters {
  search?: string;
  status?: string;
  paymentStatus?: string;
  paymentMethod?: string;
  userId?: string;
  fromDate?: string;
  toDate?: string;
  page: number;
  limit: number;
  sortBy?: string;
  sortDir?: "asc" | "desc";
}

export interface OrderItemRecord {
  id: number;
  order_id: number;
  product_id: number;
  product_slug: string;
  product_name: LocalizedString;
  thumbnail_url: string;
  variant_id: string;
  size: string;
  color: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}

export interface OrderRecord {
  id: number;
  order_number: string;
  user_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  payment_method_code: PaymentMethodCode | string;
  payment_method_id: number | null;
  currency: string;
  subtotal: number;
  shipping_fee: number;
  total: number;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  shipping_address: string;
  shipping_city: string;
  shipping_state: string;
  shipping_zip: string;
  shipping_country: string;
  notes: string;
  transaction_id: string | null;
  gateway_session_id: string | null;
  checkout_url: string | null;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
  items?: OrderItemRecord[];
}

function genOrderNumber(): string {
  const t = Date.now().toString(36).toUpperCase();
  const r = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `VST-${t}-${r}`;
}

export const OrderModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS orders (
        id                   BIGSERIAL PRIMARY KEY,
        order_number         VARCHAR(40) NOT NULL UNIQUE,
        user_id              UUID NOT NULL,
        status               VARCHAR(32) NOT NULL DEFAULT 'placed',
        payment_status       VARCHAR(32) NOT NULL DEFAULT 'pending',
        payment_method_code  VARCHAR(32) NOT NULL DEFAULT '',
        payment_method_id    BIGINT,
        currency             VARCHAR(10) NOT NULL DEFAULT 'USD',
        subtotal             DOUBLE PRECISION NOT NULL DEFAULT 0,
        shipping_fee         DOUBLE PRECISION NOT NULL DEFAULT 0,
        total                DOUBLE PRECISION NOT NULL DEFAULT 0,
        customer_name        VARCHAR(160) NOT NULL DEFAULT '',
        customer_email       VARCHAR(200) NOT NULL DEFAULT '',
        customer_phone       VARCHAR(40) NOT NULL DEFAULT '',
        shipping_address     TEXT NOT NULL DEFAULT '',
        shipping_city        VARCHAR(80) NOT NULL DEFAULT '',
        shipping_state       VARCHAR(80) NOT NULL DEFAULT '',
        shipping_zip         VARCHAR(30) NOT NULL DEFAULT '',
        shipping_country     VARCHAR(80) NOT NULL DEFAULT '',
        notes                TEXT NOT NULL DEFAULT '',
        transaction_id       VARCHAR(80),
        gateway_session_id   VARCHAR(255),
        checkout_url         TEXT,
        paid_at              TIMESTAMPTZ,
        created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS order_items (
        id             BIGSERIAL PRIMARY KEY,
        order_id       BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        product_id     BIGINT NOT NULL,
        product_slug   VARCHAR(160) NOT NULL DEFAULT '',
        product_name   JSONB NOT NULL DEFAULT '{}'::jsonb,
        thumbnail_url  TEXT NOT NULL DEFAULT '',
        variant_id     VARCHAR(80) NOT NULL DEFAULT '',
        size           VARCHAR(40) NOT NULL DEFAULT '',
        color          VARCHAR(40) NOT NULL DEFAULT '',
        quantity       INT NOT NULL DEFAULT 1,
        unit_price     DOUBLE PRECISION NOT NULL DEFAULT 0,
        line_total     DOUBLE PRECISION NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
      CREATE INDEX IF NOT EXISTS idx_orders_number ON orders(order_number);
      CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);

      -- Migrate legacy UUID ids (orders / order_items) to numeric BIGSERIAL
      DO $$
      DECLARE
        ord_id_type TEXT;
      BEGIN
        SELECT c.data_type INTO ord_id_type
        FROM information_schema.columns c
        WHERE c.table_schema = current_schema()
          AND c.table_name = 'orders'
          AND c.column_name = 'id';

        IF ord_id_type = 'uuid' THEN
          ALTER TABLE order_items DROP CONSTRAINT IF EXISTS order_items_order_id_fkey;
          ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_pkey;
          ALTER TABLE orders ADD COLUMN id_big BIGSERIAL;

          IF EXISTS (
            SELECT 1 FROM information_schema.columns c
            WHERE c.table_schema = current_schema()
              AND c.table_name = 'order_items'
              AND c.column_name = 'order_id'
              AND c.data_type = 'uuid'
          ) THEN
            ALTER TABLE order_items ADD COLUMN order_id_big BIGINT;
            UPDATE order_items oi
              SET order_id_big = o.id_big
              FROM orders o
              WHERE o.id = oi.order_id;
            ALTER TABLE order_items DROP COLUMN order_id;
            ALTER TABLE order_items RENAME COLUMN order_id_big TO order_id;
          END IF;

          IF EXISTS (
            SELECT 1 FROM information_schema.columns c
            WHERE c.table_schema = current_schema()
              AND c.table_name = 'order_items'
              AND c.column_name = 'id'
              AND c.data_type = 'uuid'
          ) THEN
            ALTER TABLE order_items DROP CONSTRAINT IF EXISTS order_items_pkey;
            ALTER TABLE order_items ADD COLUMN id_big BIGSERIAL;
            ALTER TABLE order_items DROP COLUMN id;
            ALTER TABLE order_items RENAME COLUMN id_big TO id;
            ALTER TABLE order_items ADD PRIMARY KEY (id);
            ALTER SEQUENCE order_items_id_big_seq RENAME TO order_items_id_seq;
          END IF;

          ALTER TABLE orders DROP COLUMN id;
          ALTER TABLE orders RENAME COLUMN id_big TO id;
          ALTER TABLE orders ADD PRIMARY KEY (id);
          ALTER SEQUENCE orders_id_big_seq RENAME TO orders_id_seq;
          CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
          ALTER TABLE order_items
            ADD CONSTRAINT order_items_order_id_fkey
            FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE;
        END IF;
      END $$;

      -- Reconcile abandoned checkout attempts: an unpaid order whose only
      -- payment attempts failed (and has no live/successful session) can never settle.
      DO $$
      BEGIN
        IF to_regclass('payments') IS NOT NULL THEN
          UPDATE orders o
             SET status = 'cancelled', payment_status = 'failed', updated_at = NOW()
           WHERE lower(o.status) IN ('awaiting_payment', 'pending', 'placed')
             AND lower(o.payment_status) = 'pending'
             AND EXISTS (
               SELECT 1 FROM payments p
               WHERE p.order_id = o.id AND lower(p.status) = 'failed'
             )
             AND NOT EXISTS (
               SELECT 1 FROM payments p
               WHERE p.order_id = o.id AND lower(p.status) IN ('pending', 'success')
             );
        END IF;
      END $$;

      -- Canonicalise legacy order lifecycle values to placed / shipped / delivered / cancelled.
      -- Drop the legacy check constraint first so 'placed' is accepted while rows are migrated.
      ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;

      UPDATE orders
         SET status = 'placed', updated_at = NOW()
       WHERE lower(status) IN ('pending', 'awaiting_payment', 'paid', 'processing');

      UPDATE orders
         SET status = 'delivered', updated_at = NOW()
       WHERE lower(status) = 'completed';

      UPDATE orders
         SET status = 'cancelled', updated_at = NOW()
       WHERE lower(status) IN ('failed', 'canceled');

      ALTER TABLE orders ALTER COLUMN status SET DEFAULT 'placed';
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'orders'::regclass AND conname = 'orders_status_check'
        ) THEN
          -- Keeps legacy aliases valid for any external writer while the API uses canonical values.
          ALTER TABLE orders ADD CONSTRAINT orders_status_check
            CHECK (status IN (
              'placed', 'shipped', 'delivered', 'cancelled',
              'pending', 'awaiting_payment', 'paid', 'processing',
              'completed', 'failed', 'canceled'
            ));
        END IF;
      END $$;

      -- Normalise legacy payment status aliases to pending / success / failed / cancelled.
      UPDATE orders
         SET payment_status = CASE lower(payment_status)
               WHEN 'paid' THEN 'success'
               WHEN 'completed' THEN 'success'
               WHEN 'unpaid' THEN 'pending'
               WHEN 'awaiting_payment' THEN 'pending'
               WHEN 'canceled' THEN 'cancelled'
               ELSE lower(payment_status)
             END,
             updated_at = NOW()
       WHERE lower(payment_status) IN ('paid', 'completed', 'unpaid', 'awaiting_payment', 'canceled');

      -- Cash on Delivery stays unpaid until the order is actually delivered.
      UPDATE orders
         SET payment_status = 'pending', paid_at = NULL, updated_at = NOW()
       WHERE lower(payment_method_code) = 'cod'
         AND lower(status) IN ('placed', 'shipped')
         AND (lower(payment_status) <> 'pending' OR paid_at IS NOT NULL);

      UPDATE orders
         SET payment_status = 'cancelled', paid_at = NULL, updated_at = NOW()
       WHERE lower(payment_method_code) = 'cod'
         AND lower(status) = 'cancelled'
         AND (lower(payment_status) <> 'cancelled' OR paid_at IS NOT NULL);

      UPDATE orders
         SET payment_status = 'success',
             paid_at = COALESCE(paid_at, updated_at, NOW()),
             transaction_id = COALESCE(NULLIF(transaction_id, ''), 'COD-' || order_number),
             updated_at = NOW()
       WHERE lower(payment_method_code) = 'cod'
         AND lower(status) = 'delivered'
         AND (
           lower(payment_status) <> 'success'
           OR paid_at IS NULL
           OR COALESCE(transaction_id, '') = ''
         );
    `);
  },

  async createFromCart(input: {
    userId: string;
    items: Array<{
      productId: number;
      productSlug: string;
      productName: LocalizedString;
      thumbnailUrl: string;
      variantId: string;
      size: string;
      color: string;
      quantity: number;
      unitPrice: number;
    }>;
    paymentMethodCode: string;
    paymentMethodId?: number | null;
    currency?: string;
    shippingFee?: number;
    customerName: string;
    customerEmail: string;
    customerPhone?: string;
    shippingAddress?: string;
    shippingCity?: string;
    shippingState?: string;
    shippingZip?: string;
    shippingCountry?: string;
    notes?: string;
  }): Promise<OrderRecord> {
    const subtotal = input.items.reduce((s, i) => s + i.unitPrice * i.quantity, 0);
    const shipping = input.shippingFee ?? 0;
    const total = subtotal + shipping;
    const orderNumber = genOrderNumber();

    const isCod = input.paymentMethodCode.trim().toLowerCase() === "cod";
    const { rows } = await query<OrderRecord>(
      `INSERT INTO orders (
        order_number, user_id, status, payment_status,
        payment_method_code, payment_method_id, currency,
        subtotal, shipping_fee, total,
        customer_name, customer_email, customer_phone,
        shipping_address, shipping_city, shipping_state, shipping_zip, shipping_country,
        notes, transaction_id
      ) VALUES (
        $1,$2,'placed','pending',
        $3,$4,$5,
        $6,$7,$8,
        $9,$10,$11,
        $12,$13,$14,$15,$16,
        $17,$18
      ) RETURNING *`,
      [
        orderNumber,
        input.userId,
        input.paymentMethodCode,
        input.paymentMethodId ?? null,
        input.currency ?? "USD",
        subtotal,
        shipping,
        total,
        input.customerName,
        input.customerEmail,
        input.customerPhone ?? "",
        input.shippingAddress ?? "",
        input.shippingCity ?? "",
        input.shippingState ?? "",
        input.shippingZip ?? "",
        input.shippingCountry ?? "",
        input.notes ?? "",
        isCod ? `COD-${orderNumber}` : null,
      ],
    );

    const order = rows[0];
    for (const item of input.items) {
      await query(
        `INSERT INTO order_items (
          order_id, product_id, product_slug, product_name, thumbnail_url,
          variant_id, size, color, quantity, unit_price, line_total
        ) VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11)`,
        [
          order.id,
          item.productId,
          item.productSlug,
          JSON.stringify(item.productName ?? {}),
          item.thumbnailUrl,
          item.variantId,
          item.size,
          item.color,
          item.quantity,
          item.unitPrice,
          item.unitPrice * item.quantity,
        ],
      );
    }

    return this.findById(Number(order.id), true) as Promise<OrderRecord>;
  },

  async findById(id: number, withItems = false): Promise<OrderRecord | null> {
    const { rows } = await query<OrderRecord>("SELECT * FROM orders WHERE id = $1 LIMIT 1", [id]);
    if (!rows[0]) return null;
    const order = {
      ...rows[0],
      id: Number(rows[0].id),
      subtotal: Number(rows[0].subtotal),
      shipping_fee: Number(rows[0].shipping_fee),
      total: Number(rows[0].total),
      payment_method_id:
        rows[0].payment_method_id !== null ? Number(rows[0].payment_method_id) : null,
    };
    if (withItems) {
      const items = await query<OrderItemRecord>(
        "SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC",
        [id],
      );
      order.items = items.rows.map((r) => ({
        ...r,
        id: Number(r.id),
        order_id: Number(r.order_id),
        product_id: Number(r.product_id),
        quantity: Number(r.quantity),
        unit_price: Number(r.unit_price),
        line_total: Number(r.line_total),
        product_name: r.product_name ?? {},
      }));
    }
    return order;
  },

  async findByOrderNumber(orderNumber: string): Promise<OrderRecord | null> {
    const { rows } = await query<OrderRecord>(
      "SELECT * FROM orders WHERE order_number = $1 LIMIT 1",
      [orderNumber],
    );
    if (!rows[0]) return null;
    return this.findById(Number(rows[0].id), true);
  },

  async listByUser(userId: string): Promise<OrderRecord[]> {
    const { rows } = await query<OrderRecord>(
      `SELECT * FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [userId],
    );
    return rows.map((r) => ({
      ...r,
      id: Number(r.id),
      subtotal: Number(r.subtotal),
      shipping_fee: Number(r.shipping_fee),
      total: Number(r.total),
    }));
  },

  /** Admin: paginated / searchable list of all orders with customer + item count. */
  async listAll(
    filters: OrderListFilters,
  ): Promise<{ items: AdminOrderRecord[]; total: number }> {
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (filters.search) {
      values.push(`%${filters.search}%`);
      const i = values.length;
      conditions.push(
        `(o.order_number ILIKE $${i} OR o.customer_name ILIKE $${i} OR o.customer_email ILIKE $${i}
          OR o.customer_phone ILIKE $${i} OR COALESCE(o.transaction_id, '') ILIKE $${i}
          OR o.payment_method_code ILIKE $${i} OR COALESCE(u.full_name, '') ILIKE $${i}
          OR COALESCE(u.email, '') ILIKE $${i})`,
      );
    }
    if (filters.status) {
      const status = filters.status.toLowerCase().trim();
      const statusGroup =
        status === "placed"
          ? ["placed", "pending", "awaiting_payment", "paid"]
          : status === "delivered"
            ? ["delivered", "completed"]
            : status === "cancelled"
              ? ["cancelled", "canceled", "failed"]
              : [status];
      values.push(statusGroup);
      conditions.push(`lower(o.status) = ANY($${values.length}::text[])`);
    }
    if (filters.paymentStatus) {
      const raw = filters.paymentStatus.toLowerCase().trim();
      const paymentStatus =
        raw === "paid" || raw === "completed"
          ? "success"
          : raw === "unpaid" || raw === "awaiting_payment"
            ? "pending"
            : raw === "canceled" || raw === "cancel"
              ? "cancelled"
              : raw;
      values.push(paymentStatus);
      conditions.push(
        `CASE lower(o.payment_status)
           WHEN 'paid' THEN 'success'
           WHEN 'completed' THEN 'success'
           WHEN 'unpaid' THEN 'pending'
           WHEN 'awaiting_payment' THEN 'pending'
           WHEN 'canceled' THEN 'cancelled'
           ELSE lower(o.payment_status)
         END = lower($${values.length})`,
      );
    }
    if (filters.paymentMethod) {
      values.push(filters.paymentMethod);
      conditions.push(`lower(o.payment_method_code) = lower($${values.length})`);
    }
    if (filters.userId) {
      values.push(filters.userId);
      conditions.push(`o.user_id = $${values.length}`);
    }
    if (filters.fromDate) {
      values.push(filters.fromDate);
      conditions.push(`o.created_at >= $${values.length}::date`);
    }
    if (filters.toDate) {
      values.push(filters.toDate);
      conditions.push(`o.created_at < ($${values.length}::date + interval '1 day')`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const sortColumns: Record<string, string> = {
      created_at: "o.created_at",
      updated_at: "o.updated_at",
      paid_at: "o.paid_at",
      total: "o.total",
      status: "o.status",
      payment_status: "o.payment_status",
      order_number: "o.order_number",
      customer_name: "o.customer_name",
    };
    const sortColumn = sortColumns[filters.sortBy ?? "created_at"] ?? "o.created_at";
    const sortDir = filters.sortDir === "asc" ? "ASC" : "DESC";

    const countResult = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM orders o
       LEFT JOIN users u ON u.id = o.user_id
       ${where}`,
      values,
    );
    const total = Number(countResult.rows[0]?.count ?? 0);

    const page = Math.max(1, filters.page || 1);
    const limit = Math.min(100, Math.max(1, filters.limit || 20));
    const offset = (page - 1) * limit;

    const queryValues = [...values, limit, offset];
    const { rows } = await query<AdminOrderRecord>(
      `SELECT o.*,
              u.full_name AS user_full_name,
              u.email AS user_email,
              u.phone AS user_phone,
              u.role AS user_role,
              (SELECT COALESCE(SUM(oi.quantity), 0) FROM order_items oi WHERE oi.order_id = o.id)::int AS item_count
       FROM orders o
       LEFT JOIN users u ON u.id = o.user_id
       ${where}
       ORDER BY ${sortColumn} ${sortDir}, o.id DESC
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      queryValues,
    );

    const items = rows.map((r) => ({
      ...r,
      id: Number(r.id),
      subtotal: Number(r.subtotal),
      shipping_fee: Number(r.shipping_fee),
      total: Number(r.total),
      payment_method_id: r.payment_method_id !== null ? Number(r.payment_method_id) : null,
      item_count: Number(r.item_count ?? 0),
    }));

    return { items, total };
  },

  /** Admin: update fulfillment lifecycle status (shipped / delivered / cancelled). */
  async updateStatus(
    id: number,
    status: AdminOrderActionStatus,
    note?: string,
  ): Promise<OrderRecord | null> {
    if (status === "cancelled") {
      await query(
        `UPDATE orders SET
           status = 'cancelled',
           payment_status = CASE WHEN payment_status = 'success' THEN payment_status ELSE 'cancelled' END,
           notes = CASE WHEN $2 <> '' THEN $2 ELSE notes END,
           updated_at = NOW()
         WHERE id = $1`,
        [id, note ?? ""],
      );
    } else if (status === "delivered") {
      // Delivering a COD order collects the cash — mark its payment successful now.
      await query(
        `UPDATE orders SET
           status = 'delivered',
           payment_status = CASE
             WHEN lower(payment_method_code) = 'cod' THEN 'success'
             ELSE payment_status
           END,
           paid_at = CASE
             WHEN lower(payment_method_code) = 'cod' THEN COALESCE(paid_at, NOW())
             ELSE paid_at
           END,
           transaction_id = CASE
             WHEN lower(payment_method_code) = 'cod' AND COALESCE(transaction_id, '') = ''
               THEN 'COD-' || order_number
             ELSE transaction_id
           END,
           notes = CASE WHEN $2 <> '' THEN $2 ELSE notes END,
           updated_at = NOW()
         WHERE id = $1`,
        [id, note ?? ""],
      );
    } else {
      await query(
        `UPDATE orders SET
           status = $2,
           notes = CASE WHEN $3 <> '' THEN $3 ELSE notes END,
           updated_at = NOW()
         WHERE id = $1`,
        [id, status, note ?? ""],
      );
    }
    return this.findById(id, true);
  },

  async markPaid(
    id: number,
    meta?: { transactionId?: string; gatewaySessionId?: string },
  ): Promise<OrderRecord | null> {
    await query(
      `UPDATE orders SET
         status = CASE WHEN lower(status) IN ('shipped', 'delivered') THEN status ELSE 'placed' END,
         payment_status = 'success',
         transaction_id = COALESCE($2, transaction_id),
         gateway_session_id = COALESCE($3, gateway_session_id),
         paid_at = COALESCE(paid_at, NOW()),
         updated_at = NOW()
       WHERE id = $1`,
      [id, meta?.transactionId ?? null, meta?.gatewaySessionId ?? null],
    );
    return this.findById(id, true);
  },

  async markFailed(id: number, reason?: string): Promise<OrderRecord | null> {
    await query(
      `UPDATE orders SET
         status = 'cancelled',
         payment_status = 'failed',
         notes = CASE WHEN $2 <> '' THEN $2 ELSE notes END,
         updated_at = NOW()
       WHERE id = $1 AND payment_status <> 'success'`,
      [id, reason ?? ""],
    );
    return this.findById(id, true);
  },

  async markCancelled(id: number, reason?: string): Promise<OrderRecord | null> {
    await query(
      `UPDATE orders SET
         status = 'cancelled',
         payment_status = 'cancelled',
         notes = CASE WHEN $2 <> '' THEN $2 ELSE notes END,
         updated_at = NOW()
       WHERE id = $1 AND payment_status <> 'success'`,
      [id, reason ?? ""],
    );
    return this.findById(id, true);
  },

  async setPaymentMethod(id: number, code: string, methodId: number | null): Promise<void> {
    await query(
      `UPDATE orders SET payment_method_code = $2, payment_method_id = $3, updated_at = NOW()
       WHERE id = $1`,
      [id, code, methodId],
    );
  },

  async setCheckoutUrl(
    id: number,
    checkoutUrl: string,
    gatewaySessionId?: string,
  ): Promise<void> {
    await query(
      `UPDATE orders SET checkout_url = $2, gateway_session_id = COALESCE($3, gateway_session_id), updated_at = NOW()
       WHERE id = $1`,
      [id, checkoutUrl, gatewaySessionId ?? null],
    );
  },
};