import { query } from "../config/db";

export type CurrencyStatus = "enable" | "disable";

export interface CurrencyRecord {
  id: number;
  code: string;
  name: string;
  symbol: string;
  rate_to_bdt: number;
  is_default: boolean;
  status: CurrencyStatus;
  created_at: string;
  updated_at: string;
}

function normalizeCurrency(r: CurrencyRecord): CurrencyRecord {
  return {
    ...r,
    id: Number(r.id),
    rate_to_bdt: Number(r.rate_to_bdt),
  };
}

export const CurrencyModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS currencies (
        id          BIGSERIAL PRIMARY KEY,
        code        VARCHAR(10) NOT NULL UNIQUE,
        name        VARCHAR(100) NOT NULL,
        symbol      VARCHAR(10) NOT NULL DEFAULT '',
        rate_to_bdt DOUBLE PRECISION NOT NULL DEFAULT 1,
        is_default  BOOLEAN NOT NULL DEFAULT FALSE,
        status      VARCHAR(20) NOT NULL DEFAULT 'enable',
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  },

  async seedDefaults(): Promise<void> {
    const { rows } = await query<{ count: string }>("SELECT COUNT(*)::text AS count FROM currencies");
    if (Number(rows[0]?.count ?? 0) > 0) return;

    await query(
      `INSERT INTO currencies (code, name, symbol, rate_to_bdt, is_default, status)
       VALUES
         ('BDT', 'Bangladeshi Taka', '৳', 1, TRUE, 'enable'),
         ('USD', 'US Dollar', '$', 120, FALSE, 'enable'),
         ('EUR', 'Euro', '€', 130, FALSE, 'enable')
       ON CONFLICT (code) DO NOTHING`,
    );
  },

  async list(status?: CurrencyStatus): Promise<CurrencyRecord[]> {
    const where = status ? "WHERE status = $1" : "";
    const values = status ? [status] : [];
    const { rows } = await query<CurrencyRecord>(
      `SELECT * FROM currencies ${where} ORDER BY is_default DESC, id ASC`,
      values,
    );
    return rows.map(normalizeCurrency);
  },

  async findById(id: number): Promise<CurrencyRecord | null> {
    const { rows } = await query<CurrencyRecord>("SELECT * FROM currencies WHERE id = $1 LIMIT 1", [id]);
    return rows[0] ? normalizeCurrency(rows[0]) : null;
  },

  async findByCode(code: string): Promise<CurrencyRecord | null> {
    const { rows } = await query<CurrencyRecord>(
      "SELECT * FROM currencies WHERE UPPER(code) = UPPER($1) LIMIT 1",
      [code],
    );
    return rows[0] ? normalizeCurrency(rows[0]) : null;
  },

  async findDefault(): Promise<CurrencyRecord | null> {
    const { rows } = await query<CurrencyRecord>(
      "SELECT * FROM currencies WHERE is_default = TRUE LIMIT 1",
    );
    if (rows[0]) return normalizeCurrency(rows[0]);
    const fallback = await query<CurrencyRecord>("SELECT * FROM currencies ORDER BY id ASC LIMIT 1");
    return fallback.rows[0] ? normalizeCurrency(fallback.rows[0]) : null;
  },

  async create(input: {
    code: string;
    name: string;
    symbol: string;
    rateToBdt: number;
    isDefault?: boolean;
    status?: CurrencyStatus;
  }): Promise<CurrencyRecord> {
    if (input.isDefault) {
      await query("UPDATE currencies SET is_default = FALSE WHERE is_default = TRUE");
    }
    const { rows } = await query<CurrencyRecord>(
      `INSERT INTO currencies (code, name, symbol, rate_to_bdt, is_default, status)
       VALUES (UPPER($1), $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        input.code,
        input.name,
        input.symbol,
        input.rateToBdt,
        input.isDefault ?? false,
        input.status ?? "enable",
      ],
    );
    return normalizeCurrency(rows[0]);
  },

  async update(
    id: number,
    input: {
      code?: string;
      name?: string;
      symbol?: string;
      rateToBdt?: number;
      isDefault?: boolean;
      status?: CurrencyStatus;
    },
  ): Promise<CurrencyRecord | null> {
    if (input.isDefault) {
      await query("UPDATE currencies SET is_default = FALSE WHERE id <> $1", [id]);
    }
    const fields: string[] = [];
    const values: unknown[] = [id];
    let idx = 2;

    if (input.code !== undefined) {
      fields.push(`code = UPPER($${idx++})`);
      values.push(input.code);
    }
    if (input.name !== undefined) {
      fields.push(`name = $${idx++}`);
      values.push(input.name);
    }
    if (input.symbol !== undefined) {
      fields.push(`symbol = $${idx++}`);
      values.push(input.symbol);
    }
    if (input.rateToBdt !== undefined) {
      fields.push(`rate_to_bdt = $${idx++}`);
      values.push(input.rateToBdt);
    }
    if (input.isDefault !== undefined) {
      fields.push(`is_default = $${idx++}`);
      values.push(input.isDefault);
    }
    if (input.status !== undefined) {
      fields.push(`status = $${idx++}`);
      values.push(input.status);
    }

    if (fields.length === 0) return this.findById(id);
    fields.push("updated_at = NOW()");

    const { rows } = await query<CurrencyRecord>(
      `UPDATE currencies SET ${fields.join(", ")} WHERE id = $1 RETURNING *`,
      values,
    );
    return rows[0] ? normalizeCurrency(rows[0]) : null;
  },

  async setDefault(id: number): Promise<CurrencyRecord | null> {
    await query("UPDATE currencies SET is_default = FALSE WHERE is_default = TRUE");
    const { rows } = await query<CurrencyRecord>(
      `UPDATE currencies SET is_default = TRUE, status = 'enable', updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id],
    );
    return rows[0] ? normalizeCurrency(rows[0]) : null;
  },

  async delete(id: number): Promise<boolean> {
    const res = await query("DELETE FROM currencies WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },
};
