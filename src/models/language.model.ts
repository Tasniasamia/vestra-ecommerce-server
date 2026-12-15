import { query } from "../config/db";

export interface LanguageRecord {
  id: number;
  name: string;
  code: string;
  rtl: boolean;
  is_active: boolean;
  is_default: boolean;
  flag: string;
  created_at: string;
  updated_at: string;
}

export const LanguageModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS languages (
        id         BIGSERIAL PRIMARY KEY,
        name       VARCHAR(50) NOT NULL,
        code       VARCHAR(10) NOT NULL UNIQUE,
        rtl        BOOLEAN NOT NULL DEFAULT FALSE,
        is_active  BOOLEAN NOT NULL DEFAULT TRUE,
        is_default BOOLEAN NOT NULL DEFAULT FALSE,
        flag       VARCHAR(255) NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  },

  async seedDefaults(): Promise<void> {
    const { rows } = await query<{ count: string }>("SELECT COUNT(*)::text AS count FROM languages");
    if (Number(rows[0]?.count ?? 0) > 0) return;

    await query(
      `INSERT INTO languages (name, code, rtl, is_active, is_default, flag)
       VALUES
         ('English', 'en', FALSE, TRUE, TRUE, 'GB'),
         ('বাংলা', 'bn', FALSE, TRUE, FALSE, 'BD')
       ON CONFLICT (code) DO NOTHING`,
    );
  },

  async list(activeOnly = false): Promise<LanguageRecord[]> {
    const where = activeOnly ? "WHERE is_active = TRUE" : "";
    const { rows } = await query<LanguageRecord>(
      `SELECT * FROM languages ${where} ORDER BY is_default DESC, id ASC`,
    );
    return rows.map((r) => ({ ...r, id: Number(r.id) }));
  },

  async findById(id: number): Promise<LanguageRecord | null> {
    const { rows } = await query<LanguageRecord>("SELECT * FROM languages WHERE id = $1 LIMIT 1", [id]);
    return rows[0] ? { ...rows[0], id: Number(rows[0].id) } : null;
  },

  async findByCode(code: string): Promise<LanguageRecord | null> {
    const { rows } = await query<LanguageRecord>(
      "SELECT * FROM languages WHERE LOWER(code) = LOWER($1) LIMIT 1",
      [code],
    );
    return rows[0] ? { ...rows[0], id: Number(rows[0].id) } : null;
  },

  async findDefault(): Promise<LanguageRecord | null> {
    const { rows } = await query<LanguageRecord>(
      "SELECT * FROM languages WHERE is_default = TRUE LIMIT 1",
    );
    if (rows[0]) return { ...rows[0], id: Number(rows[0].id) };
    const fallback = await query<LanguageRecord>("SELECT * FROM languages ORDER BY id ASC LIMIT 1");
    return fallback.rows[0] ? { ...fallback.rows[0], id: Number(fallback.rows[0].id) } : null;
  },

  async create(input: {
    name: string;
    code: string;
    rtl?: boolean;
    isActive?: boolean;
    isDefault?: boolean;
    flag?: string;
  }): Promise<LanguageRecord> {
    if (input.isDefault) {
      await query("UPDATE languages SET is_default = FALSE WHERE is_default = TRUE");
    }
    const { rows } = await query<LanguageRecord>(
      `INSERT INTO languages (name, code, rtl, is_active, is_default, flag)
       VALUES ($1, LOWER($2), $3, $4, $5, $6)
       RETURNING *`,
      [
        input.name,
        input.code,
        input.rtl ?? false,
        input.isActive ?? true,
        input.isDefault ?? false,
        input.flag ?? "",
      ],
    );
    return { ...rows[0], id: Number(rows[0].id) };
  },

  async update(
    id: number,
    input: {
      name?: string;
      code?: string;
      rtl?: boolean;
      isActive?: boolean;
      isDefault?: boolean;
      flag?: string;
    },
  ): Promise<LanguageRecord | null> {
    if (input.isDefault) {
      await query("UPDATE languages SET is_default = FALSE WHERE id <> $1", [id]);
    }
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
    }
    if (input.rtl !== undefined) {
      fields.push(`rtl = $${idx++}`);
      values.push(input.rtl);
    }
    if (input.isActive !== undefined) {
      fields.push(`is_active = $${idx++}`);
      values.push(input.isActive);
    }
    if (input.isDefault !== undefined) {
      fields.push(`is_default = $${idx++}`);
      values.push(input.isDefault);
    }
    if (input.flag !== undefined) {
      fields.push(`flag = $${idx++}`);
      values.push(input.flag);
    }

    if (fields.length === 0) return this.findById(id);
    fields.push("updated_at = NOW()");

    const { rows } = await query<LanguageRecord>(
      `UPDATE languages SET ${fields.join(", ")} WHERE id = $1 RETURNING *`,
      values,
    );
    return rows[0] ? { ...rows[0], id: Number(rows[0].id) } : null;
  },

  async setDefault(id: number): Promise<LanguageRecord | null> {
    await query("UPDATE languages SET is_default = FALSE WHERE is_default = TRUE");
    const { rows } = await query<LanguageRecord>(
      `UPDATE languages SET is_default = TRUE, is_active = TRUE, updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id],
    );
    return rows[0] ? { ...rows[0], id: Number(rows[0].id) } : null;
  },

  async delete(id: number): Promise<boolean> {
    const res = await query("DELETE FROM languages WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },
};
