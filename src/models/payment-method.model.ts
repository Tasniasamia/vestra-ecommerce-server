import { query } from "../config/db";
import { decryptCredentials, encryptCredentials } from "../utils/secret-crypto";

export type PaymentMethodCode = "stripe" | "sslcommerz" | "razorpay" | "cod";

export interface PaymentMethodRecord {
  id: number;
  name: string;
  code: PaymentMethodCode;
  logo_url: string;
  logo_id: number | null;
  enable: boolean;
  credentials: string;
  created_at: string;
  updated_at: string;
}

export interface PaymentMethodResponse {
  id: number;
  name: string;
  code: PaymentMethodCode;
  logo_url: string;
  logo_id: number | null;
  enable: boolean;
  credentials?: Record<string, string>;
  created_at: string;
  updated_at: string;
}

export function toPaymentMethodResponse(
  row: PaymentMethodRecord,
  includeCredentials = false,
): PaymentMethodResponse {
  return {
    id: Number(row.id),
    name: row.name,
    code: row.code,
    logo_url: row.logo_url ?? "",
    logo_id: row.logo_id !== null ? Number(row.logo_id) : null,
    enable: Boolean(row.enable),
    ...(includeCredentials ? { credentials: decryptCredentials(row.credentials) } : {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export const PaymentMethodModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS payment_methods (
        id          BIGSERIAL PRIMARY KEY,
        name        VARCHAR(100) NOT NULL,
        code        VARCHAR(32) NOT NULL UNIQUE,
        provider    VARCHAR(32) NOT NULL DEFAULT '',
        logo_url    TEXT NOT NULL DEFAULT '',
        logo_id     BIGINT,
        enable      BOOLEAN NOT NULL DEFAULT TRUE,
        credentials TEXT NOT NULL DEFAULT '',
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      -- Migrate older / alternate schemas
      ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS logo_url    TEXT NOT NULL DEFAULT '';
      ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS logo_id     BIGINT;
      ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS enable      BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS credentials TEXT NOT NULL DEFAULT '';
      ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW();
      ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW();
      ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS provider    VARCHAR(32) NOT NULL DEFAULT '';
      ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS code        VARCHAR(32);
      -- Backfill so NOT NULL never breaks inserts
      UPDATE payment_methods SET provider = code WHERE (provider IS NULL OR provider = '') AND code IS NOT NULL AND code <> '';
      UPDATE payment_methods SET code = provider WHERE (code IS NULL OR code = '') AND provider IS NOT NULL AND provider <> '';

      -- Migrate legacy UUID id schema to numeric BIGSERIAL (expected by the app)
      DO $$
      DECLARE
        pm_id_type TEXT;
      BEGIN
        SELECT c.data_type INTO pm_id_type
        FROM information_schema.columns c
        WHERE c.table_schema = current_schema()
          AND c.table_name = 'payment_methods'
          AND c.column_name = 'id';

        IF pm_id_type = 'uuid' THEN
          ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_method_id_fkey;
          ALTER TABLE payment_methods DROP CONSTRAINT IF EXISTS payment_methods_pkey;
          ALTER TABLE payment_methods ADD COLUMN id_big BIGSERIAL;

          IF EXISTS (
            SELECT 1 FROM information_schema.columns c
            WHERE c.table_schema = current_schema()
              AND c.table_name = 'orders'
              AND c.column_name = 'payment_method_id'
              AND c.data_type = 'uuid'
          ) THEN
            ALTER TABLE orders ADD COLUMN payment_method_id_big BIGINT;
            UPDATE orders o
              SET payment_method_id_big = pm.id_big
              FROM payment_methods pm
              WHERE pm.id = o.payment_method_id;
            ALTER TABLE orders DROP COLUMN payment_method_id;
            ALTER TABLE orders RENAME COLUMN payment_method_id_big TO payment_method_id;
          END IF;

          ALTER TABLE payment_methods DROP COLUMN id;
          ALTER TABLE payment_methods RENAME COLUMN id_big TO id;
          ALTER TABLE payment_methods ADD PRIMARY KEY (id);
          ALTER SEQUENCE payment_methods_id_big_seq RENAME TO payment_methods_id_seq;
          ALTER TABLE orders
            ADD CONSTRAINT orders_payment_method_id_fkey
            FOREIGN KEY (payment_method_id) REFERENCES payment_methods(id) ON DELETE SET NULL;
        END IF;
      END $$;
    `);
  },

  async list(onlyEnabled = false): Promise<PaymentMethodRecord[]> {
    const where = onlyEnabled ? "WHERE enable = TRUE" : "";
    const { rows } = await query<PaymentMethodRecord>(
      `SELECT * FROM payment_methods ${where} ORDER BY id ASC`,
    );
    return rows;
  },

  async findById(id: number): Promise<PaymentMethodRecord | null> {
    const { rows } = await query<PaymentMethodRecord>(
      "SELECT * FROM payment_methods WHERE id = $1 LIMIT 1",
      [id],
    );
    return rows[0] ?? null;
  },

  async findByCode(code: string): Promise<PaymentMethodRecord | null> {
    const { rows } = await query<PaymentMethodRecord>(
      "SELECT * FROM payment_methods WHERE LOWER(code) = LOWER($1) LIMIT 1",
      [code],
    );
    return rows[0] ?? null;
  },

  async create(input: {
    name: string;
    code: PaymentMethodCode;
    logoUrl?: string;
    logoId?: number | null;
    enable?: boolean;
    credentials?: Record<string, string>;
  }): Promise<PaymentMethodRecord> {
    const encrypted = input.credentials ? encryptCredentials(input.credentials) : "";
    const code = String(input.code).toLowerCase();
    const { rows } = await query<PaymentMethodRecord>(
      `INSERT INTO payment_methods (name, code, provider, logo_url, logo_id, enable, credentials)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        input.name,
        code,
        code, // provider = same as code (fixes NOT NULL constraint)
        input.logoUrl ?? "",
        input.logoId ?? null,
        input.enable ?? true,
        encrypted,
      ],
    );
    return rows[0];
  },

  async update(
    id: number,
    input: {
      name?: string;
      code?: PaymentMethodCode;
      logoUrl?: string;
      logoId?: number | null;
      enable?: boolean;
      credentials?: Record<string, string>;
    },
  ): Promise<PaymentMethodRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [id];
    let idx = 2;

    if (input.name !== undefined) {
      fields.push(`name = $${idx++}`);
      values.push(input.name);
    }
    if (input.code !== undefined) {
      fields.push(`code = LOWER($${idx++})`);
      values.push(input.code);
      fields.push(`provider = LOWER($${idx++})`);
      values.push(input.code);
    }
    if (input.logoUrl !== undefined) {
      fields.push(`logo_url = $${idx++}`);
      values.push(input.logoUrl);
    }
    if (input.logoId !== undefined) {
      fields.push(`logo_id = $${idx++}`);
      values.push(input.logoId);
    }
    if (input.enable !== undefined) {
      fields.push(`enable = $${idx++}`);
      values.push(input.enable);
    }
    if (input.credentials !== undefined) {
      fields.push(`credentials = $${idx++}`);
      values.push(encryptCredentials(input.credentials));
    }

    if (fields.length === 0) return this.findById(id);
    fields.push("updated_at = NOW()");

    const { rows } = await query<PaymentMethodRecord>(
      `UPDATE payment_methods SET ${fields.join(", ")} WHERE id = $1 RETURNING *`,
      values,
    );
    return rows[0] ?? null;
  },

  async delete(id: number): Promise<boolean> {
    const res = await query("DELETE FROM payment_methods WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },
};