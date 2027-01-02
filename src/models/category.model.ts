import { query } from "../config/db";
import type { LocalizedString } from "./translation.model";

export type EntityStatus = "enable" | "disable";

export interface CategoryRecord {
  id: number;
  slug: string;
  name: LocalizedString;
  title: LocalizedString;
  description: LocalizedString;
  image_url: string;
  image_id: number | null;
  status: EntityStatus;
  sort_order: number;
  product_count: number;
  total_product_count?: number;
  created_at: string;
  updated_at: string;
}

function mapCategory(row: CategoryRecord): CategoryRecord {
  return {
    ...row,
    id: Number(row.id),
    image_id: row.image_id !== null ? Number(row.image_id) : null,
    sort_order: Number(row.sort_order ?? 0),
    product_count: Number(row.product_count ?? 0),
    ...(row.total_product_count !== undefined
      ? { total_product_count: Number(row.total_product_count) }
      : {}),
    name: row.name ?? {},
    title: row.title ?? {},
    description: row.description ?? {},
  };
}

export const CategoryModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS categories (
        id          BIGSERIAL PRIMARY KEY,
        slug        VARCHAR(120) NOT NULL UNIQUE,
        name        JSONB NOT NULL DEFAULT '{}'::jsonb,
        title       JSONB NOT NULL DEFAULT '{}'::jsonb,
        description JSONB NOT NULL DEFAULT '{}'::jsonb,
        image_url   TEXT NOT NULL DEFAULT '',
        image_id    BIGINT,
        status      VARCHAR(20) NOT NULL DEFAULT 'enable',
        sort_order  INT NOT NULL DEFAULT 0,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE categories ADD COLUMN IF NOT EXISTS slug        VARCHAR(120);
      ALTER TABLE categories ADD COLUMN IF NOT EXISTS name        JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE categories ADD COLUMN IF NOT EXISTS title       JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE categories ADD COLUMN IF NOT EXISTS description JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE categories ADD COLUMN IF NOT EXISTS image_url   TEXT NOT NULL DEFAULT '';
      ALTER TABLE categories ADD COLUMN IF NOT EXISTS image_id    BIGINT;
      ALTER TABLE categories ADD COLUMN IF NOT EXISTS status      VARCHAR(20) NOT NULL DEFAULT 'enable';
      ALTER TABLE categories ADD COLUMN IF NOT EXISTS sort_order  INT NOT NULL DEFAULT 0;
      ALTER TABLE categories ADD COLUMN IF NOT EXISTS created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW();
      ALTER TABLE categories ADD COLUMN IF NOT EXISTS updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW();
      CREATE INDEX IF NOT EXISTS idx_categories_status ON categories (status);
    `);
  },

  async list(options: { onlyEnabled?: boolean; search?: string } = {}): Promise<CategoryRecord[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    if (options.onlyEnabled) {
      conditions.push("c.status = 'enable'");
    }
    if (options.search) {
      conditions.push(`(c.name::text ILIKE $${idx} OR c.title::text ILIKE $${idx} OR c.slug ILIKE $${idx})`);
      values.push(`%${options.search}%`);
      idx++;
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const { rows } = await query<CategoryRecord>(
      `SELECT
         c.*,
         COUNT(p.id) FILTER (WHERE p.status = 'enable')::int AS product_count,
         COUNT(p.id)::int AS total_product_count
       FROM categories c
       LEFT JOIN products p ON p.category_id = c.id
       ${where}
       GROUP BY c.id
       ORDER BY c.sort_order ASC, c.id ASC`,
      values,
    );

    return rows.map(mapCategory);
  },

  async findById(id: number): Promise<CategoryRecord | null> {
    const { rows } = await query<CategoryRecord>(
      `SELECT
         c.*,
         COUNT(p.id) FILTER (WHERE p.status = 'enable')::int AS product_count,
         COUNT(p.id)::int AS total_product_count
       FROM categories c
       LEFT JOIN products p ON p.category_id = c.id
       WHERE c.id = $1
       GROUP BY c.id
       LIMIT 1`,
      [id],
    );
    return rows[0] ? mapCategory(rows[0]) : null;
  },

  async findBySlug(slug: string): Promise<CategoryRecord | null> {
    const { rows } = await query<CategoryRecord>(
      `SELECT
         c.*,
         COUNT(p.id) FILTER (WHERE p.status = 'enable')::int AS product_count,
         COUNT(p.id)::int AS total_product_count
       FROM categories c
       LEFT JOIN products p ON p.category_id = c.id
       WHERE LOWER(c.slug) = LOWER($1)
       GROUP BY c.id
       LIMIT 1`,
      [slug],
    );
    return rows[0] ? mapCategory(rows[0]) : null;
  },

  async create(input: {
    slug: string;
    name: LocalizedString;
    title: LocalizedString;
    description: LocalizedString;
    imageUrl?: string;
    imageId?: number | null;
    status?: EntityStatus;
    sortOrder?: number;
  }): Promise<CategoryRecord> {
    const { rows } = await query<CategoryRecord>(
      `INSERT INTO categories (slug, name, title, description, image_url, image_id, status, sort_order)
       VALUES (LOWER($1), $2::jsonb, $3::jsonb, $4::jsonb, $5, $6, $7, $8)
       RETURNING *, 0::int AS product_count, 0::int AS total_product_count`,
      [
        input.slug,
        JSON.stringify(input.name),
        JSON.stringify(input.title),
        JSON.stringify(input.description),
        input.imageUrl ?? "",
        input.imageId ?? null,
        input.status ?? "enable",
        input.sortOrder ?? 0,
      ],
    );
    return mapCategory(rows[0]);
  },

  async update(
    id: number,
    input: {
      slug?: string;
      name?: LocalizedString;
      title?: LocalizedString;
      description?: LocalizedString;
      imageUrl?: string;
      imageId?: number | null;
      status?: EntityStatus;
      sortOrder?: number;
    },
  ): Promise<CategoryRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [id];
    let idx = 2;

    if (input.slug !== undefined) {
      fields.push(`slug = LOWER($${idx++})`);
      values.push(input.slug);
    }
    if (input.name !== undefined) {
      fields.push(`name = categories.name || $${idx++}::jsonb`);
      values.push(JSON.stringify(input.name));
    }
    if (input.title !== undefined) {
      fields.push(`title = categories.title || $${idx++}::jsonb`);
      values.push(JSON.stringify(input.title));
    }
    if (input.description !== undefined) {
      fields.push(`description = categories.description || $${idx++}::jsonb`);
      values.push(JSON.stringify(input.description));
    }
    if (input.imageUrl !== undefined) {
      fields.push(`image_url = $${idx++}`);
      values.push(input.imageUrl);
    }
    if (input.imageId !== undefined) {
      fields.push(`image_id = $${idx++}`);
      values.push(input.imageId);
    }
    if (input.status !== undefined) {
      fields.push(`status = $${idx++}`);
      values.push(input.status);
    }
    if (input.sortOrder !== undefined) {
      fields.push(`sort_order = $${idx++}`);
      values.push(input.sortOrder);
    }

    if (fields.length === 0) return this.findById(id);
    fields.push("updated_at = NOW()");

    await query(`UPDATE categories SET ${fields.join(", ")} WHERE id = $1`, values);
    return this.findById(id);
  },

  async delete(id: number): Promise<boolean> {
    const res = await query("DELETE FROM categories WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },
};
