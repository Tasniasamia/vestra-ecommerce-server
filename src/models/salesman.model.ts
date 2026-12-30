import crypto from "crypto";
import type { PoolClient } from "pg";
import { query, runQuery, withTransaction } from "../config/db";
import { AppError } from "../utils/AppError";

export type AttributionMethod = "referral_link" | "assisted_registration";
export type FollowupStatus = "pending" | "completed";

export interface SalesmanProfileRow {
  id: string;
  user_id: string;
  employee_code: string | null;
  department: string | null;
  designation: string | null;
  status: string;
  is_salesman: boolean;
  salesman_referral_code: string | null;
  salesman_assigned_at: string | null;
  salesman_assigned_by: string | null;
  full_name: string;
  email: string;
  phone: string | null;
  avatar_url: string | null;
  user_is_active: boolean;
}

export interface CustomerAttributionRow {
  id: number;
  customer_user_id: string;
  salesman_employee_id: string;
  attribution_method: AttributionMethod;
  referral_code: string | null;
  created_by_user_id: string | null;
  attributed_at: string;
  verified_at: string | null;
  customer_name?: string;
  customer_email?: string;
  customer_phone?: string | null;
  customer_registered_at?: string;
  customer_is_verified?: boolean;
  salesman_name?: string;
  salesman_email?: string;
}

export interface FollowupRow {
  id: number;
  salesman_employee_id: string;
  customer_user_id: string;
  order_id: number | null;
  note: string;
  follow_up_at: string;
  next_follow_up_at: string | null;
  status: FollowupStatus;
  outcome: string | null;
  completed_at: string | null;
  completed_by_user_id: string | null;
  created_by_user_id: string | null;
  created_at: string;
  updated_at: string;
  customer_name?: string;
  customer_email?: string;
  customer_phone?: string | null;
  salesman_name?: string;
  is_overdue?: boolean;
}

export interface SalesmanPerformanceSettings {
  onboarding_weight: number;
  confirmation_weight: number;
  followup_weight: number;
  attendance_weight: number;
  onboarding_target: number;
  updated_by?: string | null;
  updated_at?: string | null;
}

const FOLLOWUP_SELECT = `
  SELECT f.*,
         u.full_name AS customer_name,
         u.email AS customer_email,
         u.phone AS customer_phone,
         su.full_name AS salesman_name,
         (f.status = 'pending' AND f.follow_up_at < NOW()) AS is_overdue
  FROM salesman_followups f
  JOIN users u ON u.id = f.customer_user_id
  JOIN employees e ON e.id = f.salesman_employee_id
  JOIN users su ON su.id = e.user_id
`;

function toNumberRow<T>(row: T): T {
  const out: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const key of ["id", "order_id"]) {
    if (out[key] !== undefined && out[key] !== null) out[key] = Number(out[key]);
  }
  return out as T;
}

export const SalesmanModel = {
  /** Idempotent schema for salesman designation, attribution, follow-ups and scoring settings. */
  async ensureTables(): Promise<void> {
    await query(`
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS is_salesman BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS salesman_referral_code VARCHAR(32);
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS salesman_assigned_at TIMESTAMPTZ;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS salesman_assigned_by UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS salesman_orders_access_granted BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS salesman_orders_update_access_granted BOOLEAN NOT NULL DEFAULT FALSE;

      CREATE UNIQUE INDEX IF NOT EXISTS uq_employees_salesman_referral_code
        ON employees (UPPER(salesman_referral_code))
        WHERE salesman_referral_code IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_employees_is_salesman ON employees(is_salesman) WHERE is_salesman = TRUE;

      -- Salesman tracking columns on the existing orders table (no duplicate order table).
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS assigned_salesman_employee_id UUID;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS assigned_by_user_id UUID;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS confirmed_by_employee_id UUID;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS confirmed_by_user_id UUID;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;

      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'orders_assigned_salesman_fkey' AND conrelid = 'orders'::regclass
        ) THEN
          ALTER TABLE orders ADD CONSTRAINT orders_assigned_salesman_fkey
            FOREIGN KEY (assigned_salesman_employee_id) REFERENCES employees(id) ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'orders_confirmed_by_employee_fkey' AND conrelid = 'orders'::regclass
        ) THEN
          ALTER TABLE orders ADD CONSTRAINT orders_confirmed_by_employee_fkey
            FOREIGN KEY (confirmed_by_employee_id) REFERENCES employees(id) ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'orders_confirmed_by_user_fkey' AND conrelid = 'orders'::regclass
        ) THEN
          ALTER TABLE orders ADD CONSTRAINT orders_confirmed_by_user_fkey
            FOREIGN KEY (confirmed_by_user_id) REFERENCES users(id) ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'orders_assigned_by_user_fkey' AND conrelid = 'orders'::regclass
        ) THEN
          ALTER TABLE orders ADD CONSTRAINT orders_assigned_by_user_fkey
            FOREIGN KEY (assigned_by_user_id) REFERENCES users(id) ON DELETE SET NULL;
        END IF;
      END $$;

      CREATE INDEX IF NOT EXISTS idx_orders_assigned_salesman
        ON orders(assigned_salesman_employee_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_orders_confirmed_by_salesman
        ON orders(confirmed_by_employee_id, confirmed_at DESC);

      -- One attribution per customer. Existing customers can never be re-attributed,
      -- and an attribution only counts once the customer verifies their email.
      CREATE TABLE IF NOT EXISTS customer_attributions (
        id                   BIGSERIAL PRIMARY KEY,
        customer_user_id     UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        salesman_employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
        attribution_method   VARCHAR(32) NOT NULL DEFAULT 'referral_link'
                             CHECK (attribution_method IN ('referral_link','assisted_registration')),
        referral_code        VARCHAR(32),
        created_by_user_id   UUID REFERENCES users(id) ON DELETE SET NULL,
        attributed_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        verified_at          TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_customer_attributions_salesman
        ON customer_attributions(salesman_employee_id, attributed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_customer_attributions_verified
        ON customer_attributions(verified_at DESC) WHERE verified_at IS NOT NULL;

      -- Salesman follow-up log. Records stay pending until explicitly completed.
      CREATE TABLE IF NOT EXISTS salesman_followups (
        id                   BIGSERIAL PRIMARY KEY,
        salesman_employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
        customer_user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        order_id             BIGINT REFERENCES orders(id) ON DELETE SET NULL,
        note                 TEXT NOT NULL DEFAULT '',
        follow_up_at         TIMESTAMPTZ NOT NULL,
        next_follow_up_at    TIMESTAMPTZ,
        status               VARCHAR(12) NOT NULL DEFAULT 'pending'
                             CHECK (status IN ('pending','completed')),
        outcome              TEXT,
        completed_at         TIMESTAMPTZ,
        completed_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        created_by_user_id   UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_salesman_followups_salesman
        ON salesman_followups(salesman_employee_id, follow_up_at DESC);
      CREATE INDEX IF NOT EXISTS idx_salesman_followups_customer
        ON salesman_followups(customer_user_id, follow_up_at DESC);
      CREATE INDEX IF NOT EXISTS idx_salesman_followups_status
        ON salesman_followups(status, follow_up_at);

      -- Assignment history preserves every reassignment with responsible admin.
      CREATE TABLE IF NOT EXISTS order_assignment_history (
        id                         BIGSERIAL PRIMARY KEY,
        order_id                   BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        from_salesman_employee_id  UUID REFERENCES employees(id) ON DELETE SET NULL,
        to_salesman_employee_id    UUID REFERENCES employees(id) ON DELETE SET NULL,
        assigned_by_user_id        UUID REFERENCES users(id) ON DELETE SET NULL,
        note                       TEXT NOT NULL DEFAULT '',
        created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_order_assignment_history_order
        ON order_assignment_history(order_id, created_at DESC);

      -- Configurable, transparent salesman scoring (singleton row id = 1).
      CREATE TABLE IF NOT EXISTS salesman_performance_settings (
        id                  SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        onboarding_weight   NUMERIC(5,4) NOT NULL DEFAULT 0.20 CHECK (onboarding_weight >= 0 AND onboarding_weight <= 1),
        confirmation_weight NUMERIC(5,4) NOT NULL DEFAULT 0.30 CHECK (confirmation_weight >= 0 AND confirmation_weight <= 1),
        followup_weight     NUMERIC(5,4) NOT NULL DEFAULT 0.20 CHECK (followup_weight >= 0 AND followup_weight <= 1),
        attendance_weight   NUMERIC(5,4) NOT NULL DEFAULT 0.30 CHECK (attendance_weight >= 0 AND attendance_weight <= 1),
        onboarding_target   INTEGER NOT NULL DEFAULT 5 CHECK (onboarding_target > 0),
        updated_by          UUID REFERENCES users(id) ON DELETE SET NULL,
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO salesman_performance_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    `);
  },

  /* --------------------------- Referral codes --------------------------- */
  async generateReferralCode(client: Pick<PoolClient, "query">): Promise<string> {
    for (let i = 0; i < 10; i++) {
      const code = `SLS-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
      const { rowCount } = await client.query(
        "SELECT 1 FROM employees WHERE UPPER(salesman_referral_code) = $1 LIMIT 1",
        [code],
      );
      if (!rowCount) return code;
    }
    throw new AppError("Could not generate a unique referral code.", 500);
  },

  async findSalesmanByReferralCode(code: string): Promise<SalesmanProfileRow | null> {
    const { rows } = await query<SalesmanProfileRow>(
      `SELECT e.id, e.user_id, e.employee_code, e.department, e.designation, e.status,
              e.is_salesman, e.salesman_referral_code, e.salesman_assigned_at, e.salesman_assigned_by,
              u.full_name, u.email, u.phone, u.avatar_url, u.is_active AS user_is_active
       FROM employees e JOIN users u ON u.id = e.user_id
       WHERE UPPER(e.salesman_referral_code) = UPPER($1)
         AND e.is_salesman = TRUE AND e.status <> 'terminated'
       LIMIT 1`,
      [code],
    );
    return rows[0] ?? null;
  },

  async findSalesmanById(employeeId: string): Promise<SalesmanProfileRow | null> {
    const { rows } = await query<SalesmanProfileRow>(
      `SELECT e.id, e.user_id, e.employee_code, e.department, e.designation, e.status,
              e.is_salesman, e.salesman_referral_code, e.salesman_assigned_at, e.salesman_assigned_by,
              u.full_name, u.email, u.phone, u.avatar_url, u.is_active AS user_is_active
       FROM employees e JOIN users u ON u.id = e.user_id
       WHERE e.id = $1
       LIMIT 1`,
      [employeeId],
    );
    return rows[0] ?? null;
  },

  async findSalesmanByUserId(userId: string): Promise<SalesmanProfileRow | null> {
    const { rows } = await query<SalesmanProfileRow>(
      `SELECT e.id, e.user_id, e.employee_code, e.department, e.designation, e.status,
              e.is_salesman, e.salesman_referral_code, e.salesman_assigned_at, e.salesman_assigned_by,
              u.full_name, u.email, u.phone, u.avatar_url, u.is_active AS user_is_active
       FROM employees e JOIN users u ON u.id = e.user_id
       WHERE e.user_id = $1
       LIMIT 1`,
      [userId],
    );
    return rows[0] ?? null;
  },

  async listSalesmen(): Promise<SalesmanProfileRow[]> {
    const { rows } = await query<SalesmanProfileRow>(
      `SELECT e.id, e.user_id, e.employee_code, e.department, e.designation, e.status,
              e.is_salesman, e.salesman_referral_code, e.salesman_assigned_at, e.salesman_assigned_by,
              u.full_name, u.email, u.phone, u.avatar_url, u.is_active AS user_is_active
       FROM employees e JOIN users u ON u.id = e.user_id
       WHERE e.is_salesman = TRUE
       ORDER BY u.full_name ASC`,
    );
    return rows;
  },

  /** Designate an existing employee as Salesman and grant only the scoped Salesman permissions. */
  async assignSalesman(employeeId: string, actorUserId: string): Promise<SalesmanProfileRow> {
    await withTransaction(async (client) => {
      const empRes = await client.query<{
        id: string;
        user_id: string;
        status: string;
        is_salesman: boolean;
        salesman_referral_code: string | null;
        user_role: string;
      }>(
        `SELECT e.id, e.user_id, e.status, e.is_salesman, e.salesman_referral_code, u.role AS user_role
         FROM employees e JOIN users u ON u.id = e.user_id
         WHERE e.id = $1 FOR UPDATE OF e`,
        [employeeId],
      );
      const emp = empRes.rows[0];
      if (!emp) throw new AppError("Employee not found.", 404);
      if (emp.status === "terminated") {
        throw new AppError("Terminated employees cannot be designated as salesmen.", 400);
      }
      if (emp.user_role !== "employee") {
        throw new AppError("Only accounts linked to an employee profile can be salesmen.", 400);
      }

      let referralCode = emp.salesman_referral_code;
      if (!referralCode) {
        referralCode = await this.generateReferralCode(client);
      }

      await client.query(
        `UPDATE employees
         SET is_salesman = TRUE,
             salesman_referral_code = COALESCE(salesman_referral_code, $2),
             salesman_assigned_at = NOW(),
             salesman_assigned_by = $3,
             updated_at = NOW()
         WHERE id = $1`,
        [employeeId, referralCode, actorUserId],
      );

      // Preserve all existing permissions; only ensure `salesman` and `orders` access.
      await client.query(
        "DELETE FROM employee_permissions WHERE user_id = $1 AND module_key = 'salesman'",
        [emp.user_id],
      );
      await client.query(
        `INSERT INTO employee_permissions
           (user_id, module_key, can_view, can_create, can_update, can_delete, granted_by)
         VALUES ($1, 'salesman', TRUE, TRUE, TRUE, FALSE, $2)`,
        [emp.user_id, actorUserId],
      );
      const existingOrders = await client.query<{ can_update: boolean }>(
        "SELECT can_update FROM employee_permissions WHERE user_id = $1 AND module_key = 'orders' LIMIT 1",
        [emp.user_id],
      );
      if (existingOrders.rowCount) {
        const hadUpdate = existingOrders.rows[0]?.can_update === true;
        await client.query(
          `UPDATE employee_permissions
           SET can_view = TRUE, can_update = TRUE, granted_by = COALESCE(granted_by, $2)
           WHERE user_id = $1 AND module_key = 'orders'`,
          [emp.user_id, actorUserId],
        );
        if (!hadUpdate) {
          // Remember that assignment added `update` on top of pre-existing view access.
          await client.query(
            "UPDATE employees SET salesman_orders_update_access_granted = TRUE WHERE id = $1",
            [employeeId],
          );
        }
      } else {
        await client.query(
          `INSERT INTO employee_permissions
             (user_id, module_key, can_view, can_create, can_update, can_delete, granted_by)
           VALUES ($1, 'orders', TRUE, FALSE, TRUE, FALSE, $2)`,
          [emp.user_id, actorUserId],
        );
        // Remember that orders access was granted by the salesman assignment so
        // removal can revoke only what the assignment added.
        await client.query(
          "UPDATE employees SET salesman_orders_access_granted = TRUE WHERE id = $1",
          [employeeId],
        );
      }
    });
    const profile = await this.findSalesmanById(employeeId);
    if (!profile) throw new AppError("Employee not found.", 404);
    return profile;
  },

  /** Remove Salesman responsibility (history on orders/attributions/follow-ups is preserved). */
  async removeSalesman(employeeId: string, actorUserId: string): Promise<SalesmanProfileRow> {
    await withTransaction(async (client) => {
      const empRes = await client.query<{
        id: string;
        user_id: string;
        salesman_orders_access_granted: boolean;
        salesman_orders_update_access_granted: boolean;
      }>(
        `SELECT id, user_id, salesman_orders_access_granted, salesman_orders_update_access_granted
         FROM employees WHERE id = $1 FOR UPDATE`,
        [employeeId],
      );
      const emp = empRes.rows[0];
      if (!emp) throw new AppError("Employee not found.", 404);

      await client.query(
        `UPDATE employees
         SET is_salesman = FALSE,
             salesman_assigned_at = NULL,
             salesman_assigned_by = NULL,
             salesman_orders_access_granted = FALSE,
             salesman_orders_update_access_granted = FALSE,
             updated_at = NOW()
         WHERE id = $1`,
        [employeeId],
      );
      await client.query(
        "DELETE FROM employee_permissions WHERE user_id = $1 AND module_key = 'salesman'",
        [emp.user_id],
      );
      // Only revoke orders access that the salesman assignment itself granted;
      // pre-existing employee permissions are left untouched.
      if (emp.salesman_orders_access_granted) {
        await client.query(
          "DELETE FROM employee_permissions WHERE user_id = $1 AND module_key = 'orders'",
          [emp.user_id],
        );
      } else if (emp.salesman_orders_update_access_granted) {
        // Keep the pre-existing orders row/other flags, but revert the update grant.
        await client.query(
          `UPDATE employee_permissions SET can_update = FALSE
           WHERE user_id = $1 AND module_key = 'orders'`,
          [emp.user_id],
        );
      }
      void actorUserId;
    });
    const profile = await this.findSalesmanById(employeeId);
    if (!profile) throw new AppError("Employee not found.", 404);
    return profile;
  },

  /* --------------------------- Attribution --------------------------- */
  async createPendingAttribution(
    client: PoolClient | undefined,
    input: {
      customerUserId: string;
      salesmanEmployeeId: string;
      method: AttributionMethod;
      referralCode?: string | null;
      createdByUserId?: string | null;
    },
  ): Promise<CustomerAttributionRow | null> {
    const { rows } = await runQuery<CustomerAttributionRow>(
      client,
      `INSERT INTO customer_attributions
         (customer_user_id, salesman_employee_id, attribution_method, referral_code, created_by_user_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (customer_user_id) DO NOTHING
       RETURNING *`,
      [
        input.customerUserId,
        input.salesmanEmployeeId,
        input.method,
        input.referralCode ?? null,
        input.createdByUserId ?? null,
      ],
    );
    return rows[0] ?? null;
  },

  async markAttributionVerified(client: PoolClient | undefined, customerUserId: string): Promise<void> {
    await runQuery(
      client,
      `UPDATE customer_attributions
       SET verified_at = COALESCE(verified_at, NOW())
       WHERE customer_user_id = $1`,
      [customerUserId],
    );
  },

  async getAttributionForCustomer(customerUserId: string): Promise<CustomerAttributionRow | null> {
    const { rows } = await query<CustomerAttributionRow>(
      `SELECT ca.*, su.full_name AS salesman_name, su.email AS salesman_email
       FROM customer_attributions ca
       JOIN employees e ON e.id = ca.salesman_employee_id
       JOIN users su ON su.id = e.user_id
       WHERE ca.customer_user_id = $1
       LIMIT 1`,
      [customerUserId],
    );
    const row = rows[0];
    return row ? { ...row, id: Number(row.id) } : null;
  },

  async listAttributedCustomers(filters: {
    salesmanEmployeeId?: string;
    search?: string;
    verifiedOnly?: boolean;
    includeUnverified?: boolean;
    from?: string;
    to?: string;
    limit?: number;
  } = {}): Promise<CustomerAttributionRow[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    const add = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
    if (filters.salesmanEmployeeId) {
      conditions.push(`ca.salesman_employee_id = ${add(filters.salesmanEmployeeId)}`);
    }
    if (filters.verifiedOnly === true) {
      conditions.push("ca.verified_at IS NOT NULL");
    } else if (filters.includeUnverified === false) {
      conditions.push("ca.verified_at IS NOT NULL");
    }
    if (filters.search) {
      const p = add(`%${filters.search}%`);
      conditions.push(
        `(u.full_name ILIKE ${p} OR u.email ILIKE ${p} OR COALESCE(u.phone, '') ILIKE ${p})`,
      );
    }
    if (filters.from) {
      conditions.push(`COALESCE(ca.verified_at, ca.attributed_at)::date >= ${add(filters.from)}::date`);
    }
    if (filters.to) {
      conditions.push(
        `COALESCE(ca.verified_at, ca.attributed_at)::date <= ${add(filters.to)}::date`,
      );
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.min(500, Math.max(1, filters.limit ?? 200));
    const { rows } = await query<CustomerAttributionRow>(
      `SELECT ca.*,
              u.full_name AS customer_name,
              u.email AS customer_email,
              u.phone AS customer_phone,
              u.created_at AS customer_registered_at,
              u.is_verified AS customer_is_verified,
              su.full_name AS salesman_name,
              su.email AS salesman_email
       FROM customer_attributions ca
       JOIN users u ON u.id = ca.customer_user_id
       JOIN employees e ON e.id = ca.salesman_employee_id
       JOIN users su ON su.id = e.user_id
       ${where}
       ORDER BY COALESCE(ca.verified_at, ca.attributed_at) DESC, ca.id DESC
       LIMIT ${limit}`,
      values,
    );
    return rows.map((r) => ({
      ...r,
      id: Number(r.id),
      // Only verified customers are considered onboarded; expose effective registration date.
      customer_registered_at: r.customer_registered_at,
    }));
  },

  /* --------------------------- Follow-ups --------------------------- */
  async listFollowups(filters: {
    salesmanEmployeeId?: string;
    customerUserId?: string;
    customerSearch?: string;
    status?: FollowupStatus;
    from?: string;
    to?: string;
    overdue?: boolean;
    limit?: number;
  } = {}): Promise<FollowupRow[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    const add = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
    if (filters.salesmanEmployeeId) {
      conditions.push(`f.salesman_employee_id = ${add(filters.salesmanEmployeeId)}`);
    }
    if (filters.customerUserId) {
      conditions.push(`f.customer_user_id = ${add(filters.customerUserId)}`);
    }
    if (filters.customerSearch) {
      const p = add(`%${filters.customerSearch}%`);
      conditions.push(`(u.full_name ILIKE ${p} OR u.email ILIKE ${p} OR COALESCE(u.phone,'') ILIKE ${p})`);
    }
    if (filters.status) {
      conditions.push(`f.status = ${add(filters.status)}`);
    }
    if (filters.from) {
      conditions.push(`f.follow_up_at >= ${add(filters.from)}::date`);
    }
    if (filters.to) {
      conditions.push(`f.follow_up_at < (${add(filters.to)}::date + interval '1 day')`);
    }
    if (filters.overdue) {
      conditions.push("f.status = 'pending' AND f.follow_up_at < NOW()");
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.min(500, Math.max(1, filters.limit ?? 200));
    const { rows } = await query<FollowupRow>(
      `${FOLLOWUP_SELECT} ${where}
       ORDER BY f.follow_up_at DESC, f.id DESC
       LIMIT ${limit}`,
      values,
    );
    return rows.map((r) => toNumberRow(r));
  },

  async findFollowupById(id: number, client?: PoolClient): Promise<FollowupRow | null> {
    const { rows } = await runQuery<FollowupRow>(
      client,
      `${FOLLOWUP_SELECT} WHERE f.id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ? toNumberRow(rows[0]) : null;
  },

  async createFollowup(
    client: PoolClient | undefined,
    input: {
      salesmanEmployeeId: string;
      customerUserId: string;
      orderId?: number | null;
      note: string;
      followUpAt: string;
      nextFollowUpAt?: string | null;
      createdByUserId: string;
    },
  ): Promise<FollowupRow> {
    const { rows } = await runQuery<{ id: string }>(
      client,
      `INSERT INTO salesman_followups
         (salesman_employee_id, customer_user_id, order_id, note, follow_up_at, next_follow_up_at, status, created_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7)
       RETURNING id`,
      [
        input.salesmanEmployeeId,
        input.customerUserId,
        input.orderId ?? null,
        input.note,
        input.followUpAt,
        input.nextFollowUpAt ?? null,
        input.createdByUserId,
      ],
    );
    const created = await this.findFollowupById(Number(rows[0].id), client);
    if (!created) throw new AppError("Follow-up could not be created.", 500);
    return created;
  },

  async updateFollowup(
    id: number,
    input: {
      note?: string;
      followUpAt?: string;
      nextFollowUpAt?: string | null;
      status?: FollowupStatus;
      outcome?: string | null;
      completedByUserId?: string | null;
    },
  ): Promise<FollowupRow | null> {
    const fields: string[] = [];
    const values: unknown[] = [id];
    const add = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
    if (input.note !== undefined) fields.push(`note = ${add(input.note)}`);
    if (input.followUpAt !== undefined) fields.push(`follow_up_at = ${add(input.followUpAt)}`);
    if (input.nextFollowUpAt !== undefined) {
      fields.push(`next_follow_up_at = ${add(input.nextFollowUpAt)}`);
    }
    if (input.outcome !== undefined) fields.push(`outcome = ${add(input.outcome)}`);
    if (input.status !== undefined) {
      fields.push(`status = ${add(input.status)}`);
      if (input.status === "completed") {
        fields.push("completed_at = COALESCE(completed_at, NOW())");
        fields.push(`completed_by_user_id = COALESCE(completed_by_user_id, ${add(input.completedByUserId ?? null)})`);
      } else {
        fields.push("completed_at = NULL");
        fields.push("completed_by_user_id = NULL");
      }
    }
    if (fields.length === 0) {
      return this.findFollowupById(id);
    }
    fields.push("updated_at = NOW()");
    const { rows } = await query<{ id: string }>(
      `UPDATE salesman_followups SET ${fields.join(", ")} WHERE id = $1 RETURNING id`,
      values,
    );
    if (!rows[0]) return null;
    return this.findFollowupById(Number(rows[0].id));
  },

  /* --------------------------- Performance settings --------------------------- */
  async getPerformanceSettings(): Promise<SalesmanPerformanceSettings> {
    const { rows } = await query<{
      onboarding_weight: string;
      confirmation_weight: string;
      followup_weight: string;
      attendance_weight: string;
      onboarding_target: number;
      updated_by: string | null;
      updated_at: string | null;
    }>(
      `SELECT onboarding_weight, confirmation_weight, followup_weight, attendance_weight,
              onboarding_target, updated_by, updated_at
       FROM salesman_performance_settings WHERE id = 1 LIMIT 1`,
    );
    const row = rows[0];
    if (!row) {
      return {
        onboarding_weight: 0.2,
        confirmation_weight: 0.3,
        followup_weight: 0.2,
        attendance_weight: 0.3,
        onboarding_target: 5,
        updated_by: null,
        updated_at: null,
      };
    }
    return {
      onboarding_weight: Number(row.onboarding_weight),
      confirmation_weight: Number(row.confirmation_weight),
      followup_weight: Number(row.followup_weight),
      attendance_weight: Number(row.attendance_weight),
      onboarding_target: Number(row.onboarding_target),
      updated_by: row.updated_by,
      updated_at: row.updated_at,
    };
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
    await query(
      `INSERT INTO salesman_performance_settings
         (id, onboarding_weight, confirmation_weight, followup_weight, attendance_weight, onboarding_target, updated_by, updated_at)
       VALUES (1, $1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (id) DO UPDATE SET
         onboarding_weight = EXCLUDED.onboarding_weight,
         confirmation_weight = EXCLUDED.confirmation_weight,
         followup_weight = EXCLUDED.followup_weight,
         attendance_weight = EXCLUDED.attendance_weight,
         onboarding_target = EXCLUDED.onboarding_target,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()`,
      [
        input.onboarding_weight,
        input.confirmation_weight,
        input.followup_weight,
        input.attendance_weight,
        input.onboarding_target,
        actorUserId,
      ],
    );
    return this.getPerformanceSettings();
  },
};
