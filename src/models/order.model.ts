import type { PoolClient } from "pg";
import { query, runQuery, withTransaction } from "../config/db";
import { AppError } from "../utils/AppError";
import type { LocalizedString } from "./translation.model";
import type { PaymentMethodCode } from "./payment-method.model";

/** Canonical order lifecycle. Online payment success never changes this lifecycle. */
export type OrderStatus = "pending" | "confirmed" | "shipped" | "delivered" | "cancelled";

export type PaymentStatus = "pending" | "success" | "failed" | "cancelled";

export type AdminOrderActionStatus = "shipped" | "delivered" | "cancelled";

export interface OrderActor {
  userId: string;
  employeeId?: string | null;
  isAdmin: boolean;
}

export interface AdminOrderRecord extends OrderRecord {
  user_full_name?: string | null;
  user_email?: string | null;
  user_phone?: string | null;
  user_role?: string | null;
  item_count?: number;
  assigned_salesman_name?: string | null;
  assigned_salesman_email?: string | null;
  assigned_salesman_user_id?: string | null;
  confirmed_by_name?: string | null;
  confirmed_by_email?: string | null;
  confirmed_by_user_name?: string | null;
}

export interface OrderListFilters {
  search?: string;
  status?: string;
  paymentStatus?: string;
  paymentMethod?: string;
  userId?: string;
  assignedSalesman?: string;
  confirmedBySalesman?: string;
  unassignedOnly?: boolean;
  /** Non-admin scope: assigned to / confirmed by the employee, plus the unassigned pending queue. */
  scopeEmployeeId?: string;
  fromDate?: string;
  toDate?: string;
  page: number;
  limit: number;
  sortBy?: string;
  sortDir?: "asc" | "desc";
  includeItems?: boolean;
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
  assigned_salesman_employee_id: string | null;
  assigned_at: string | null;
  assigned_by_user_id: string | null;
  confirmed_by_employee_id: string | null;
  confirmed_by_user_id: string | null;
  confirmed_at: string | null;
  created_at: string;
  updated_at: string;
  items?: OrderItemRecord[];
  /* Joined display fields (present on detail/list queries). */
  assigned_salesman_name?: string | null;
  assigned_salesman_email?: string | null;
  assigned_salesman_user_id?: string | null;
  confirmed_by_name?: string | null;
  confirmed_by_email?: string | null;
  confirmed_by_user_name?: string | null;
}

export interface OrderStatusHistoryRecord {
  id: number;
  order_id: number;
  from_status: string | null;
  to_status: string;
  changed_by_user_id: string | null;
  changed_by_employee_id: string | null;
  note: string;
  created_at: string;
}

const ORDER_SELECT = `
  SELECT o.*,
         se.user_id AS assigned_salesman_user_id,
         su.full_name AS assigned_salesman_name,
         su.email AS assigned_salesman_email,
         ce.user_id AS confirmed_by_employee_user_id,
         cu.full_name AS confirmed_by_name,
         cu.email AS confirmed_by_email,
         cbu.full_name AS confirmed_by_user_name
  FROM orders o
  LEFT JOIN employees se ON se.id = o.assigned_salesman_employee_id
  LEFT JOIN users su ON su.id = se.user_id
  LEFT JOIN employees ce ON ce.id = o.confirmed_by_employee_id
  LEFT JOIN users cu ON cu.id = ce.user_id
  LEFT JOIN users cbu ON cbu.id = o.confirmed_by_user_id
`;

function genOrderNumber(): string {
  const t = Date.now().toString(36).toUpperCase();
  const r = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `VST-${t}-${r}`;
}

function normalizeOrderRow<T>(r: T): T {
  const out: Record<string, unknown> = { ...(r as unknown as Record<string, unknown>) };
  for (const key of ["id", "payment_method_id"]) {
    if (out[key] !== undefined && out[key] !== null) out[key] = Number(out[key]);
  }
  if (out.subtotal !== undefined) out.subtotal = Number(out.subtotal);
  if (out.shipping_fee !== undefined) out.shipping_fee = Number(out.shipping_fee);
  if (out.total !== undefined) out.total = Number(out.total);
  if (out.item_count !== undefined && out.item_count !== null) out.item_count = Number(out.item_count);
  return out as T;
}

async function recordStatusHistory(
  client: PoolClient,
  input: {
    orderId: number;
    fromStatus: string | null;
    toStatus: string;
    actor?: OrderActor;
    note?: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO order_status_history
       (order_id, from_status, to_status, changed_by_user_id, changed_by_employee_id, note)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      input.orderId,
      input.fromStatus,
      input.toStatus,
      input.actor?.userId ?? null,
      input.actor?.employeeId ?? null,
      input.note ?? "",
    ],
  );
}

async function notifyUser(
  client: PoolClient,
  userId: string,
  input: { type: string; title: string; body: string; link?: string },
): Promise<void> {
  try {
    await client.query(
      `INSERT INTO notifications (user_id, type, title, body, link)
       VALUES ($1, $2, $3, $4, $5)`,
      [userId, input.type, input.title, input.body, input.link ?? null],
    );
  } catch (err) {
    console.error("Failed to create notification:", err instanceof Error ? err.message : err);
  }
}

export const OrderModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS orders (
        id                   BIGSERIAL PRIMARY KEY,
        order_number         VARCHAR(40) NOT NULL UNIQUE,
        user_id              UUID NOT NULL,
        status               VARCHAR(32) NOT NULL DEFAULT 'pending',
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

      -- Salesman assignment / confirmation columns (FK constraints added once employees exists).
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS assigned_salesman_employee_id UUID;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS assigned_by_user_id UUID;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS confirmed_by_employee_id UUID;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS confirmed_by_user_id UUID;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;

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

      -- Order status transition history (audit trail preserved across all lifecycle changes).
      CREATE TABLE IF NOT EXISTS order_status_history (
        id                     BIGSERIAL PRIMARY KEY,
        order_id               BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        from_status            VARCHAR(32),
        to_status              VARCHAR(32) NOT NULL,
        changed_by_user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
        changed_by_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
        note                   TEXT NOT NULL DEFAULT '',
        created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_order_status_history_order
        ON order_status_history(order_id, created_at DESC);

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

      -- Canonicalise legacy lifecycle values to pending / confirmed / shipped / delivered / cancelled.
      -- Online payment success does NOT change the order status; every new order starts Pending.
      ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;

      UPDATE orders
         SET status = 'pending', updated_at = NOW()
       WHERE lower(status) IN ('placed', 'awaiting_payment', 'paid', 'processing', 'pending');

      UPDATE orders
         SET status = 'confirmed', updated_at = NOW()
       WHERE lower(status) = 'confirmed';

      UPDATE orders
         SET status = 'delivered', updated_at = NOW()
       WHERE lower(status) = 'completed';

      UPDATE orders
         SET status = 'cancelled', updated_at = NOW()
       WHERE lower(status) IN ('failed', 'canceled');

      ALTER TABLE orders ALTER COLUMN status SET DEFAULT 'pending';
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'orders'::regclass AND conname = 'orders_status_check'
        ) THEN
          ALTER TABLE orders ADD CONSTRAINT orders_status_check
            CHECK (status IN ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled'));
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
         AND lower(status) IN ('pending', 'confirmed', 'shipped')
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

    const orderId = await withTransaction(async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO orders (
          order_number, user_id, status, payment_status,
          payment_method_code, payment_method_id, currency,
          subtotal, shipping_fee, total,
          customer_name, customer_email, customer_phone,
          shipping_address, shipping_city, shipping_state, shipping_zip, shipping_country,
          notes, transaction_id
        ) VALUES (
          $1,$2,'pending','pending',
          $3,$4,$5,
          $6,$7,$8,
          $9,$10,$11,
          $12,$13,$14,$15,$16,
          $17,$18
        ) RETURNING id`,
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
      const id = Number(rows[0].id);
      for (const item of input.items) {
        await client.query(
          `INSERT INTO order_items (
            order_id, product_id, product_slug, product_name, thumbnail_url,
            variant_id, size, color, quantity, unit_price, line_total
          ) VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11)`,
          [
            id,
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
      await recordStatusHistory(client, {
        orderId: id,
        fromStatus: null,
        toStatus: "pending",
        note: "Order created",
      });
      return id;
    });

    return (await this.findById(orderId, true)) as OrderRecord;
  },

  async findById(id: number, withItems = false): Promise<OrderRecord | null> {
    const { rows } = await query<OrderRecord>(`${ORDER_SELECT} WHERE o.id = $1 LIMIT 1`, [id]);
    if (!rows[0]) return null;
    const order = normalizeOrderRow(rows[0]);
    delete (order as unknown as Record<string, unknown>).confirmed_by_employee_user_id;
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
    const { rows } = await query<{ id: string }>(
      "SELECT id FROM orders WHERE order_number = $1 LIMIT 1",
      [orderNumber],
    );
    if (!rows[0]) return null;
    return this.findById(Number(rows[0].id), true);
  },

  async listByUser(userId: string): Promise<OrderRecord[]> {
    const { rows } = await query<OrderRecord>(
      `${ORDER_SELECT} WHERE o.user_id = $1 ORDER BY o.created_at DESC LIMIT 50`,
      [userId],
    );
    return rows.map((r) => {
      const order = normalizeOrderRow(r);
      delete (order as unknown as Record<string, unknown>).confirmed_by_employee_user_id;
      return order;
    });
  },

  async listStatusHistory(orderId: number): Promise<OrderStatusHistoryRecord[]> {
    const { rows } = await query<OrderStatusHistoryRecord>(
      `SELECT * FROM order_status_history
       WHERE order_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100`,
      [orderId],
    );
    return rows.map((r) => ({ ...r, id: Number(r.id), order_id: Number(r.order_id) }));
  },

  async listAssignmentHistory(
    orderId: number,
  ): Promise<
    Array<{
      id: number;
      order_id: number;
      from_salesman_employee_id: string | null;
      to_salesman_employee_id: string | null;
      assigned_by_user_id: string | null;
      note: string;
      created_at: string;
      from_salesman_name?: string | null;
      to_salesman_name?: string | null;
    }>
  > {
    const { rows } = await query<Record<string, unknown>>(
      `SELECT h.*,
              fu.full_name AS from_salesman_name,
              tu.full_name AS to_salesman_name
       FROM order_assignment_history h
       LEFT JOIN employees fe ON fe.id = h.from_salesman_employee_id
       LEFT JOIN users fu ON fu.id = fe.user_id
       LEFT JOIN employees te ON te.id = h.to_salesman_employee_id
       LEFT JOIN users tu ON tu.id = te.user_id
       WHERE h.order_id = $1
       ORDER BY h.created_at DESC, h.id DESC
       LIMIT 50`,
      [orderId],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      order_id: Number(r.order_id),
      from_salesman_employee_id: (r.from_salesman_employee_id as string | null) ?? null,
      to_salesman_employee_id: (r.to_salesman_employee_id as string | null) ?? null,
      assigned_by_user_id: (r.assigned_by_user_id as string | null) ?? null,
      note: String(r.note ?? ""),
      created_at: String(r.created_at),
      from_salesman_name: (r.from_salesman_name as string | null) ?? null,
      to_salesman_name: (r.to_salesman_name as string | null) ?? null,
    }));
  },

  /** Paginated / searchable list. Scope filtering is applied for non-admin staff. */
  async listAll(
    filters: OrderListFilters,
  ): Promise<{ items: AdminOrderRecord[]; total: number }> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    const push = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };

    if (filters.search) {
      const p = push(`%${filters.search}%`);
      conditions.push(
        `(o.order_number ILIKE ${p} OR o.customer_name ILIKE ${p} OR o.customer_email ILIKE ${p}
          OR o.customer_phone ILIKE ${p} OR COALESCE(o.transaction_id, '') ILIKE ${p}
          OR o.payment_method_code ILIKE ${p} OR COALESCE(u.full_name, '') ILIKE ${p}
          OR COALESCE(u.email, '') ILIKE ${p} OR COALESCE(su.full_name, '') ILIKE ${p})`,
      );
    }
    if (filters.status) {
      const status = filters.status.toLowerCase().trim();
      const statusGroup =
        status === "pending" || status === "placed"
          ? ["pending", "placed", "awaiting_payment", "paid", "processing"]
          : status === "delivered"
            ? ["delivered", "completed"]
            : status === "cancelled"
              ? ["cancelled", "canceled", "failed"]
              : [status];
      conditions.push(`lower(o.status) = ANY(${push(statusGroup)}::text[])`);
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
      const p = push(paymentStatus);
      conditions.push(
        `CASE lower(o.payment_status)
           WHEN 'paid' THEN 'success'
           WHEN 'completed' THEN 'success'
           WHEN 'unpaid' THEN 'pending'
           WHEN 'awaiting_payment' THEN 'pending'
           WHEN 'canceled' THEN 'cancelled'
           ELSE lower(o.payment_status)
         END = lower(${p})`,
      );
    }
    if (filters.paymentMethod) {
      conditions.push(`lower(o.payment_method_code) = lower(${push(filters.paymentMethod)})`);
    }
    if (filters.userId) {
      conditions.push(`o.user_id = ${push(filters.userId)}`);
    }
    if (filters.assignedSalesman) {
      conditions.push(`o.assigned_salesman_employee_id = ${push(filters.assignedSalesman)}`);
    }
    if (filters.confirmedBySalesman) {
      conditions.push(`o.confirmed_by_employee_id = ${push(filters.confirmedBySalesman)}`);
    }
    if (filters.unassignedOnly) {
      conditions.push("o.assigned_salesman_employee_id IS NULL");
    }
    if (filters.scopeEmployeeId) {
      const p = push(filters.scopeEmployeeId);
      conditions.push(
        `(o.assigned_salesman_employee_id = ${p} OR o.confirmed_by_employee_id = ${p}
          OR (o.assigned_salesman_employee_id IS NULL AND o.status = 'pending'))`,
      );
    }
    if (filters.fromDate) {
      conditions.push(`o.created_at >= ${push(filters.fromDate)}::date`);
    }
    if (filters.toDate) {
      conditions.push(`o.created_at < (${push(filters.toDate)}::date + interval '1 day')`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const joins = `
      LEFT JOIN users u ON u.id = o.user_id
      LEFT JOIN employees se ON se.id = o.assigned_salesman_employee_id
      LEFT JOIN users su ON su.id = se.user_id
    `;

    const sortColumns: Record<string, string> = {
      created_at: "o.created_at",
      updated_at: "o.updated_at",
      paid_at: "o.paid_at",
      confirmed_at: "o.confirmed_at",
      assigned_at: "o.assigned_at",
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
       ${joins}
       ${where}`,
      values,
    );
    const total = Number(countResult.rows[0]?.count ?? 0);

    const page = Math.max(1, filters.page || 1);
    const limit = Math.min(100, Math.max(1, filters.limit || 20));
    const offset = (page - 1) * limit;

    const { rows } = await query<Record<string, unknown>>(
      `SELECT o.*,
              u.full_name AS user_full_name,
              u.email AS user_email,
              u.phone AS user_phone,
              u.role AS user_role,
              su.full_name AS assigned_salesman_name,
              su.email AS assigned_salesman_email,
              se.user_id AS assigned_salesman_user_id,
              cu.full_name AS confirmed_by_name,
              cu.email AS confirmed_by_email,
              cbu.full_name AS confirmed_by_user_name,
              (SELECT COALESCE(SUM(oi.quantity), 0) FROM order_items oi WHERE oi.order_id = o.id)::int AS item_count
       FROM orders o
       ${joins}
       LEFT JOIN employees ce ON ce.id = o.confirmed_by_employee_id
       LEFT JOIN users cu ON cu.id = ce.user_id
       LEFT JOIN users cbu ON cbu.id = o.confirmed_by_user_id
       ${where}
       ORDER BY ${sortColumn} ${sortDir}, o.id DESC
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, limit, offset],
    );

    const items = rows.map((r) => normalizeOrderRow(r) as unknown as AdminOrderRecord);

    if (filters.includeItems && items.length > 0) {
      const ids = items.map((i) => i.id);
      const itemRows = await query<OrderItemRecord>(
        "SELECT * FROM order_items WHERE order_id = ANY($1::bigint[]) ORDER BY id ASC",
        [ids],
      );
      const byOrder = new Map<number, OrderItemRecord[]>();
      for (const r of itemRows.rows) {
        const oid = Number(r.order_id);
        const item: OrderItemRecord = {
          ...r,
          id: Number(r.id),
          order_id: oid,
          product_id: Number(r.product_id),
          quantity: Number(r.quantity),
          unit_price: Number(r.unit_price),
          line_total: Number(r.line_total),
          product_name: r.product_name ?? {},
        };
        const list = byOrder.get(oid) ?? [];
        list.push(item);
        byOrder.set(oid, list);
      }
      for (const item of items) {
        item.items = byOrder.get(item.id) ?? [];
      }
    }

    return { items, total };
  },

  /**
   * Atomically confirm a Pending order. Locks the order row so concurrent confirmations
   * cannot both succeed; records the confirming salesman/user and timestamp.
   */
  async confirmOrder(
    id: number,
    actor: OrderActor,
    note = "",
  ): Promise<{ order: OrderRecord; changed: boolean }> {
    const changed = await withTransaction(async (client) => {
      const { rows } = await client.query<OrderRecord>(
        "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
        [id],
      );
      const order = rows[0];
      if (!order) throw new AppError("Order not found.", 404);

      // Enforce ownership before exposing any order state to non-admin staff:
      // a salesman must never be able to probe another salesman's order
      // (e.g. by distinguishing "already confirmed" from "cancelled").
      if (!actor.isAdmin) {
        if (!actor.employeeId) throw new AppError("Salesman profile required.", 403);
        if (
          order.assigned_salesman_employee_id &&
          order.assigned_salesman_employee_id !== actor.employeeId
        ) {
          throw new AppError("This order is assigned to another salesman.", 403);
        }
      }

      if (order.status === "cancelled") {
        throw new AppError("Cancelled orders cannot be confirmed.", 400);
      }
      if (order.confirmed_at || ["confirmed", "shipped", "delivered"].includes(order.status)) {
        throw new AppError("Order has already been confirmed.", 409);
      }
      if (order.status !== "pending") {
        throw new AppError(`Only pending orders can be confirmed (current: ${order.status}).`, 400);
      }

      // Credit the acting salesman, or the assigned salesman when an admin confirms on their behalf.
      const confirmerEmployeeId = actor.employeeId ?? order.assigned_salesman_employee_id ?? null;

      const updated = await client.query<{ id: string }>(
        `UPDATE orders
         SET status = 'confirmed',
             confirmed_at = NOW(),
             confirmed_by_user_id = $2,
             confirmed_by_employee_id = $3,
             assigned_salesman_employee_id = COALESCE(assigned_salesman_employee_id, $3::uuid),
             assigned_at = CASE
               WHEN assigned_salesman_employee_id IS NULL AND $3::uuid IS NOT NULL THEN NOW()
               ELSE assigned_at
             END,
             updated_at = NOW()
         WHERE id = $1 AND status = 'pending'
         RETURNING id`,
        [id, actor.userId, confirmerEmployeeId],
      );
      if (!updated.rowCount) {
        throw new AppError("Order has already been confirmed or updated.", 409);
      }

      await recordStatusHistory(client, {
        orderId: id,
        fromStatus: "pending",
        toStatus: "confirmed",
        actor,
        note,
      });

      if (confirmerEmployeeId) {
        const empRes = await client.query<{ user_id: string }>(
          "SELECT user_id FROM employees WHERE id = $1",
          [confirmerEmployeeId],
        );
        const confirmerUserId = empRes.rows[0]?.user_id;
        if (confirmerUserId && confirmerUserId !== actor.userId) {
          await notifyUser(client, confirmerUserId, {
            type: "order.confirmed",
            title: "Order confirmed",
            body: `Order ${order.order_number} was confirmed.`,
            link: "/employee/salesman/orders",
          });
        }
      }
      return true;
    });

    const order = await this.findById(id, true);
    if (!order) throw new AppError("Order not found.", 404);
    return { order, changed };
  },

  /** Admin: assign or reassign an order to a designated salesman (or unassign). */
  async assignSalesman(
    id: number,
    salesmanEmployeeId: string | null,
    actorUserId: string,
    note = "",
  ): Promise<{ order: OrderRecord; changed: boolean }> {
    let changed = false;
    await withTransaction(async (client) => {
      const { rows } = await client.query<OrderRecord>(
        "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
        [id],
      );
      const order = rows[0];
      if (!order) throw new AppError("Order not found.", 404);
      if (order.status === "delivered" || order.status === "cancelled") {
        throw new AppError("Delivered or cancelled orders cannot be reassigned.", 400);
      }
      if ((order.assigned_salesman_employee_id ?? null) === (salesmanEmployeeId ?? null)) {
        return;
      }

      let targetUserId: string | null = null;
      if (salesmanEmployeeId) {
        const empRes = await client.query<{
          id: string;
          user_id: string;
          is_salesman: boolean;
          status: string;
          user_role: string;
        }>(
          `SELECT e.id, e.user_id, e.is_salesman, e.status, u.role AS user_role
           FROM employees e JOIN users u ON u.id = e.user_id
           WHERE e.id = $1 LIMIT 1`,
          [salesmanEmployeeId],
        );
        const emp = empRes.rows[0];
        if (!emp) throw new AppError("Salesman not found.", 404);
        if (!emp.is_salesman || emp.status === "terminated" || emp.user_role !== "employee") {
          throw new AppError("Selected employee is not an active salesman.", 400);
        }
        targetUserId = emp.user_id;
      }

      await client.query(
        `UPDATE orders
         SET assigned_salesman_employee_id = $2,
             assigned_at = CASE WHEN $2::uuid IS NULL THEN NULL ELSE NOW() END,
             assigned_by_user_id = $3,
             updated_at = NOW()
         WHERE id = $1`,
        [id, salesmanEmployeeId, actorUserId],
      );
      await client.query(
        `INSERT INTO order_assignment_history
           (order_id, from_salesman_employee_id, to_salesman_employee_id, assigned_by_user_id, note)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, order.assigned_salesman_employee_id ?? null, salesmanEmployeeId, actorUserId, note],
      );
      if (targetUserId) {
        await notifyUser(client, targetUserId, {
          type: "order.assigned",
          title: "New order assigned",
          body: `Order ${order.order_number} has been assigned to you for confirmation.`,
          link: "/employee/salesman/orders",
        });
      }
      changed = true;
    });
    const order = await this.findById(id, true);
    if (!order) throw new AppError("Order not found.", 404);
    return { order, changed };
  },

  /**
   * Advance fulfillment status: Confirmed → Shipped → Delivered, or cancel from
   * Pending/Confirmed. Payment status stays independent (COD settles on delivery).
   */
  async updateStatus(
    id: number,
    status: AdminOrderActionStatus,
    note = "",
    actor?: OrderActor,
  ): Promise<{ order: OrderRecord | null; changed: boolean }> {
    let changed = false;
    await withTransaction(async (client) => {
      const { rows } = await client.query<OrderRecord>(
        "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
        [id],
      );
      const existing = rows[0];
      if (!existing) throw new AppError("Order not found.", 404);

      if (actor && !actor.isAdmin) {
        if (!actor.employeeId) throw new AppError("Staff profile required.", 403);
        const ownsOrder =
          existing.assigned_salesman_employee_id === actor.employeeId ||
          existing.confirmed_by_employee_id === actor.employeeId;
        if (!ownsOrder) {
          throw new AppError("This order is outside your assigned scope.", 403);
        }
      }

      if (existing.status === "delivered" && status !== "delivered") {
        throw new AppError("Delivered orders cannot be updated.", 400);
      }
      if (existing.status === "cancelled" && status !== "cancelled") {
        throw new AppError("Cancelled orders cannot be updated.", 400);
      }
      if (existing.status === status) {
        return;
      }
      // Lifecycle is strictly forward-only: Pending → Confirmed → Shipped → Delivered,
      // with cancellation only from Pending or Confirmed. Confirmation itself goes
      // through confirmOrder(); status updates may only ship, deliver or cancel.
      if (status === "shipped" && existing.status !== "confirmed") {
        throw new AppError("Order must be confirmed before it can be shipped.", 400);
      }
      if (status === "delivered" && existing.status !== "shipped") {
        throw new AppError("Order must be shipped before it can be delivered.", 400);
      }
      if (status === "cancelled" && existing.status === "shipped") {
        throw new AppError("Shipped orders cannot be cancelled.", 400);
      }

      if (status === "cancelled") {
        await client.query(
          `UPDATE orders SET
             status = 'cancelled',
             payment_status = CASE WHEN payment_status = 'success' THEN payment_status ELSE 'cancelled' END,
             notes = CASE WHEN $2 <> '' THEN $2 ELSE notes END,
             updated_at = NOW()
           WHERE id = $1`,
          [id, note],
        );
      } else if (status === "delivered") {
        // Delivering a COD order collects the cash — mark its payment successful now.
        await client.query(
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
          [id, note],
        );
      } else {
        await client.query(
          `UPDATE orders SET
             status = $2,
             notes = CASE WHEN $3 <> '' THEN $3 ELSE notes END,
             updated_at = NOW()
           WHERE id = $1`,
          [id, status, note],
        );
      }

      await recordStatusHistory(client, {
        orderId: id,
        fromStatus: existing.status,
        toStatus: status,
        actor,
        note,
      });
      changed = true;
    });
    return { order: await this.findById(id, true), changed };
  },

  /** Payment success: records payment state only — the order lifecycle stays untouched. */
  async markPaid(
    id: number,
    meta?: { transactionId?: string; gatewaySessionId?: string },
  ): Promise<OrderRecord | null> {
    await query(
      `UPDATE orders SET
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
    await withTransaction(async (client) => {
      const { rows } = await client.query<OrderRecord>(
        "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
        [id],
      );
      const order = rows[0];
      if (!order || order.payment_status === "success") return;
      const nextStatus = order.status === "pending" ? "cancelled" : order.status;
      await client.query(
        `UPDATE orders SET
           status = $2,
           payment_status = 'failed',
           notes = CASE WHEN $3 <> '' THEN $3 ELSE notes END,
           updated_at = NOW()
         WHERE id = $1`,
        [id, nextStatus, reason ?? ""],
      );
      if (nextStatus !== order.status) {
        await recordStatusHistory(client, {
          orderId: id,
          fromStatus: order.status,
          toStatus: nextStatus,
          note: reason || "Online payment failed",
        });
      }
    });
    return this.findById(id, true);
  },

  async markCancelled(id: number, reason?: string): Promise<OrderRecord | null> {
    await withTransaction(async (client) => {
      const { rows } = await client.query<OrderRecord>(
        "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
        [id],
      );
      const order = rows[0];
      if (!order || order.payment_status === "success") return;
      const nextStatus = order.status === "pending" ? "cancelled" : order.status;
      await client.query(
        `UPDATE orders SET
           status = $2,
           payment_status = 'cancelled',
           notes = CASE WHEN $3 <> '' THEN $3 ELSE notes END,
           updated_at = NOW()
         WHERE id = $1`,
        [id, nextStatus, reason ?? ""],
      );
      if (nextStatus !== order.status) {
        await recordStatusHistory(client, {
          orderId: id,
          fromStatus: order.status,
          toStatus: nextStatus,
          note: reason || "Online payment cancelled",
        });
      }
    });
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

/** Exposed for other modules that need to check existence on a transaction client. */
export async function lockOrderRow(
  client: PoolClient,
  id: number,
): Promise<OrderRecord | null> {
  const { rows } = await client.query<OrderRecord>("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [
    id,
  ]);
  return rows[0] ?? null;
}

/** Record a payment-related order cancellation from payment flows on a transaction client. */
export async function recordOrderHistoryWithClient(
  client: PoolClient,
  input: { orderId: number; fromStatus: string | null; toStatus: string; note?: string },
): Promise<void> {
  await recordStatusHistory(client, {
    orderId: input.orderId,
    fromStatus: input.fromStatus,
    toStatus: input.toStatus,
    note: input.note,
  });
}

/** Small helper so callers can keep using a transaction client for order reads. */
export async function findOrderWithClient(
  client: PoolClient,
  id: number,
): Promise<OrderRecord | null> {
  const { rows } = await runQuery<OrderRecord>(
    client,
    `${ORDER_SELECT} WHERE o.id = $1 LIMIT 1`,
    [id],
  );
  return rows[0] ? normalizeOrderRow(rows[0]) : null;
}
