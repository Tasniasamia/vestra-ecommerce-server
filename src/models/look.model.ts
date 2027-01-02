import { query } from "../config/db";
import type { EntityStatus } from "./category.model";
import type { ProductImageItem, ProductVariant } from "./product.model";
import type { LocalizedString } from "./translation.model";

export interface LookProductAssociationInput {
  product_id: number;
  pin_left?: number;
  pin_top?: number;
  sort_order?: number;
}

export interface PopulatedLookProduct {
  id: number;
  slug: string;
  name: LocalizedString;
  title: LocalizedString;
  description: LocalizedString;
  thumbnail_url: string;
  images: ProductImageItem[];
  price: number;
  discount_price: number | null;
  stock_quantity: number;
  product_type: string;
  subcategory: string;
  variants: ProductVariant[];
  status: EntityStatus;
  pin_left: number;
  pin_top: number;
  sort_order: number;
}

export interface LookRecord {
  id: number;
  name: LocalizedString;
  title: LocalizedString;
  image_url: string;
  image_id: number | null;
  status: EntityStatus;
  sort_order: number;
  products: PopulatedLookProduct[];
  created_at: string;
  updated_at: string;
}

interface RawLookRow {
  id: number | string;
  name: LocalizedString;
  title: LocalizedString;
  image_url: string;
  image_id: number | string | null;
  status: EntityStatus;
  sort_order: number | string;
  created_at: string;
  updated_at: string;
}

interface RawLookProductRow {
  look_id: number | string;
  pin_left: number;
  pin_top: number;
  sort_order: number;
  id: number | string;
  slug: string;
  name: LocalizedString;
  title: LocalizedString;
  description: LocalizedString;
  thumbnail_url: string;
  images: ProductImageItem[];
  price: number;
  discount_price: number | null;
  stock_quantity: number;
  product_type: string;
  subcategory: string;
  variants: ProductVariant[];
  status: EntityStatus;
}

async function hydrateLooks(
  rawLooks: RawLookRow[],
  onlyEnabledProducts: boolean,
): Promise<LookRecord[]> {
  if (rawLooks.length === 0) return [];

  const lookIds = rawLooks.map((l) => Number(l.id));
  const statusFilter = onlyEnabledProducts ? "AND p.status = 'enable'" : "";

  const { rows: joined } = await query<RawLookProductRow>(
    `SELECT
       lp.look_id,
       lp.pin_left,
       lp.pin_top,
       lp.sort_order,
       p.id,
       p.slug,
       p.name,
       p.title,
       p.description,
       p.thumbnail_url,
       p.images,
       p.price,
       p.discount_price,
       p.stock_quantity,
       p.product_type,
       p.subcategory,
       p.variants,
       p.status
     FROM look_products lp
     INNER JOIN products p ON p.id = lp.product_id
     WHERE lp.look_id = ANY($1::bigint[]) ${statusFilter}
     ORDER BY lp.sort_order ASC, lp.product_id ASC`,
    [lookIds],
  );

  const byLook = new Map<number, PopulatedLookProduct[]>();
  for (const row of joined) {
    const lid = Number(row.look_id);
    const list = byLook.get(lid) ?? [];
    list.push({
      id: Number(row.id),
      slug: row.slug,
      name: row.name ?? {},
      title: row.title ?? {},
      description: row.description ?? {},
      thumbnail_url: row.thumbnail_url ?? "",
      images: Array.isArray(row.images) ? row.images : [],
      price: Number(row.price),
      discount_price: row.discount_price !== null ? Number(row.discount_price) : null,
      stock_quantity: Number(row.stock_quantity ?? 0),
      product_type: row.product_type ?? "",
      subcategory: row.subcategory ?? "",
      variants: Array.isArray(row.variants) ? row.variants : [],
      status: row.status,
      pin_left: Number(row.pin_left ?? 50),
      pin_top: Number(row.pin_top ?? 50),
      sort_order: Number(row.sort_order ?? 0),
    });
    byLook.set(lid, list);
  }

  return rawLooks.map((l) => ({
    id: Number(l.id),
    name: l.name ?? {},
    title: l.title ?? {},
    image_url: l.image_url,
    image_id: l.image_id !== null ? Number(l.image_id) : null,
    status: l.status,
    sort_order: Number(l.sort_order ?? 0),
    products: byLook.get(Number(l.id)) ?? [],
    created_at: l.created_at,
    updated_at: l.updated_at,
  }));
}

export const LookModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS looks (
        id         BIGSERIAL PRIMARY KEY,
        name       JSONB NOT NULL DEFAULT '{}'::jsonb,
        title      JSONB NOT NULL DEFAULT '{}'::jsonb,
        image_url  TEXT NOT NULL DEFAULT '',
        image_id   BIGINT,
        status     VARCHAR(20) NOT NULL DEFAULT 'enable',
        sort_order INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE looks ADD COLUMN IF NOT EXISTS name       JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE looks ADD COLUMN IF NOT EXISTS title      JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE looks ADD COLUMN IF NOT EXISTS image_url  TEXT NOT NULL DEFAULT '';
      ALTER TABLE looks ADD COLUMN IF NOT EXISTS image_id   BIGINT;
      ALTER TABLE looks ADD COLUMN IF NOT EXISTS status     VARCHAR(20) NOT NULL DEFAULT 'enable';
      ALTER TABLE looks ADD COLUMN IF NOT EXISTS sort_order INT NOT NULL DEFAULT 0;
      ALTER TABLE looks ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
      ALTER TABLE looks ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

      CREATE TABLE IF NOT EXISTS look_products (
        look_id    BIGINT NOT NULL REFERENCES looks(id) ON DELETE CASCADE,
        product_id BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        pin_left   DOUBLE PRECISION NOT NULL DEFAULT 50,
        pin_top    DOUBLE PRECISION NOT NULL DEFAULT 50,
        sort_order INT NOT NULL DEFAULT 0,
        PRIMARY KEY (look_id, product_id)
      );

      CREATE INDEX IF NOT EXISTS idx_looks_status ON looks (status);
      CREATE INDEX IF NOT EXISTS idx_look_products_look ON look_products (look_id);
      CREATE INDEX IF NOT EXISTS idx_look_products_product ON look_products (product_id);
    `);
  },

  async list(options: { onlyEnabled?: boolean } = {}): Promise<LookRecord[]> {
    const where = options.onlyEnabled ? "WHERE status = 'enable'" : "";
    const { rows } = await query<RawLookRow>(
      `SELECT * FROM looks ${where} ORDER BY sort_order ASC, id DESC`,
    );
    return hydrateLooks(rows, Boolean(options.onlyEnabled));
  },

  async findById(id: number, onlyEnabled = false): Promise<LookRecord | null> {
    const where = onlyEnabled ? "WHERE id = $1 AND status = 'enable'" : "WHERE id = $1";
    const { rows } = await query<RawLookRow>(`SELECT * FROM looks ${where} LIMIT 1`, [id]);
    if (!rows[0]) return null;
    const hydrated = await hydrateLooks(rows, onlyEnabled);
    return hydrated[0] ?? null;
  },

  async replaceProducts(lookId: number, items: LookProductAssociationInput[]): Promise<void> {
    await query("DELETE FROM look_products WHERE look_id = $1", [lookId]);

    const seen = new Set<number>();
    let order = 0;
    for (const item of items) {
      if (seen.has(item.product_id)) continue;
      seen.add(item.product_id);
      await query(
        `INSERT INTO look_products (look_id, product_id, pin_left, pin_top, sort_order)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (look_id, product_id) DO NOTHING`,
        [lookId, item.product_id, item.pin_left ?? 50, item.pin_top ?? 50, item.sort_order ?? order],
      );
      order++;
    }
  },

  async create(input: {
    name: LocalizedString;
    title: LocalizedString;
    imageUrl: string;
    imageId?: number | null;
    status?: EntityStatus;
    sortOrder?: number;
    products: LookProductAssociationInput[];
  }): Promise<LookRecord> {
    const { rows } = await query<{ id: number | string }>(
      `INSERT INTO looks (name, title, image_url, image_id, status, sort_order)
       VALUES ($1::jsonb, $2::jsonb, $3, $4, $5, $6)
       RETURNING id`,
      [
        JSON.stringify(input.name),
        JSON.stringify(input.title),
        input.imageUrl,
        input.imageId ?? null,
        input.status ?? "enable",
        input.sortOrder ?? 0,
      ],
    );

    const lookId = Number(rows[0].id);
    if (input.products.length > 0) {
      await this.replaceProducts(lookId, input.products);
    }

    const created = await this.findById(lookId, false);
    return created!;
  },

  async update(
    id: number,
    input: Partial<{
      name: LocalizedString;
      title: LocalizedString;
      imageUrl: string;
      imageId: number | null;
      status: EntityStatus;
      sortOrder: number;
      products: LookProductAssociationInput[];
    }>,
  ): Promise<LookRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [id];
    let idx = 2;

    if (input.name !== undefined) {
      fields.push(`name = looks.name || $${idx++}::jsonb`);
      values.push(JSON.stringify(input.name));
    }
    if (input.title !== undefined) {
      fields.push(`title = looks.title || $${idx++}::jsonb`);
      values.push(JSON.stringify(input.title));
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

    if (fields.length > 0) {
      fields.push("updated_at = NOW()");
      const res = await query(`UPDATE looks SET ${fields.join(", ")} WHERE id = $1`, values);
      if ((res.rowCount ?? 0) === 0) return null;
    }

    if (input.products !== undefined) {
      await this.replaceProducts(id, input.products);
    }

    return this.findById(id, false);
  },

  async delete(id: number): Promise<boolean> {
    const res = await query("DELETE FROM looks WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },
};
