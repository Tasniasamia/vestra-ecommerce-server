import { query } from "../config/db";

export type LocalizedString = Record<string, string>;

export interface TranslationRecord {
  id: number;
  key: string;
  values: LocalizedString;
  created_at: string;
  updated_at: string;
}

interface RawTranslationRow {
  id: number | string;
  key: string;
  lang_values: LocalizedString;
  created_at: string;
  updated_at: string;
}

function mapRow(r: RawTranslationRow): TranslationRecord {
  return {
    id: Number(r.id),
    key: r.key,
    values: r.lang_values ?? {},
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export const TranslationModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS translations (
        id          BIGSERIAL PRIMARY KEY,
        key         VARCHAR(255) NOT NULL UNIQUE,
        lang_values JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  },

  async seedDefaults(): Promise<void> {
    const { rows } = await query<{ count: string }>("SELECT COUNT(*)::text AS count FROM translations");
    if (Number(rows[0]?.count ?? 0) > 0) return;

    const defaults: Array<[string, LocalizedString]> = [
      ["Home", { en: "Home", bn: "হোম" }],
      ["About", { en: "About", bn: "আমাদের সম্পর্কে" }],
      ["Collections", { en: "Collections", bn: "কালেকশন" }],
      ["Faq", { en: "Faq", bn: "প্রশ্নোত্তর" }],
      ["Contact", { en: "Contact", bn: "যোগাযোগ" }],
      ["Sign In", { en: "Sign In", bn: "সাইন ইন" }],
      ["Dashboard", { en: "Dashboard", bn: "ড্যাশবোর্ড" }],
      ["Profile", { en: "Profile", bn: "প্রোফাইল" }],
      ["Sign Out", { en: "Sign Out", bn: "সাইন আউট" }],
    ];

    for (const [key, values] of defaults) {
      await query(
        `INSERT INTO translations (key, lang_values)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO NOTHING`,
        [key, JSON.stringify(values)],
      );
    }
  },

  async list(): Promise<TranslationRecord[]> {
    const { rows } = await query<RawTranslationRow>(
      "SELECT * FROM translations ORDER BY key ASC",
    );
    return rows.map(mapRow);
  },

  async getGrouped(): Promise<Record<string, LocalizedString>> {
    const items = await this.list();
    const dict: Record<string, LocalizedString> = {};
    for (const item of items) {
      dict[item.key] = item.values;
    }
    return dict;
  },

  async findByKey(key: string): Promise<TranslationRecord | null> {
    const { rows } = await query<RawTranslationRow>(
      "SELECT * FROM translations WHERE key = $1 LIMIT 1",
      [key],
    );
    return rows[0] ? mapRow(rows[0]) : null;
  },

  async upsert(key: string, values: LocalizedString): Promise<TranslationRecord> {
    const { rows } = await query<RawTranslationRow>(
      `INSERT INTO translations (key, lang_values)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (key) DO UPDATE
       SET lang_values = translations.lang_values || EXCLUDED.lang_values,
           updated_at = NOW()
       RETURNING *`,
      [key, JSON.stringify(values)],
    );
    return mapRow(rows[0]);
  },

  async bulkUpsert(items: Array<{ key: string; values: LocalizedString }>): Promise<TranslationRecord[]> {
    const results: TranslationRecord[] = [];
    for (const item of items) {
      results.push(await this.upsert(item.key, item.values));
    }
    return results;
  },

  async deleteByKey(key: string): Promise<boolean> {
    const res = await query("DELETE FROM translations WHERE key = $1", [key]);
    return (res.rowCount ?? 0) > 0;
  },
};
