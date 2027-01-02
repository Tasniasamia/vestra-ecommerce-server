import { query } from "../config/db";
import { QueryBuilder } from "../utils/query-builder";
import type { HoodieValidationResult } from "../services/hoodie-vision.service";
import type { EntityStatus } from "./category.model";
import type { LocalizedString } from "./translation.model";

export interface ProductImageItem {
  id: number;
  url: string;
}

export interface ProductVariant {
  id: string;
  size: string;
  color?: string;
  stock: number;
  price?: number;
  available: boolean;
}

export interface ProductDetailedInfo {
  badge?: string;
  fit_note?: string;
  accordion?: Array<{ title: string; body: string }>;
  hotspots?: Array<{ left: number; top: number; label: string; copy: string }>;
}

export interface ProductRecord {
  id: number;
  slug: string;
  name: LocalizedString;
  title: LocalizedString;
  description: LocalizedString;
  detailed_info: ProductDetailedInfo;
  thumbnail_url: string;
  thumbnail_id: number | null;
  source_image_url: string;
  source_media_id: number | null;
  images: ProductImageItem[];
  price: number;
  discount_price: number | null;
  stock_quantity: number;
  /** Average rating 0–5 (DB column). */
  rating: number;
  /** Number of ratings/reviews. */
  reviews_count: number;
  category_id: number | null;
  category_slug?: string | null;
  category_name?: LocalizedString | null;
  category_status?: EntityStatus | null;
  product_type: string;
  subcategory: string;
  attributes: Record<string, string>;
  variants: ProductVariant[];
  status: EntityStatus;
  hoodie_validation: HoodieValidationResult | null;
  likes_count: number;
  comments_count: number;
  is_liked?: boolean;
  created_at: string;
  updated_at: string;
}

function mapProduct(row: ProductRecord): ProductRecord {
  return {
    ...row,
    id: Number(row.id),
    thumbnail_id: row.thumbnail_id !== null ? Number(row.thumbnail_id) : null,
    source_image_url: row.source_image_url ?? "",
    source_media_id:
      row.source_media_id !== undefined && row.source_media_id !== null
        ? Number(row.source_media_id)
        : null,
    category_id: row.category_id !== null ? Number(row.category_id) : null,
    price: Number(row.price),
    discount_price: row.discount_price !== null ? Number(row.discount_price) : null,
    stock_quantity: Number(row.stock_quantity ?? 0),
    rating: Math.min(5, Math.max(0, Number(row.rating ?? 0))),
    reviews_count: Number(row.reviews_count ?? 0),
    likes_count: Number(row.likes_count ?? 0),
    comments_count: Number(row.comments_count ?? 0),
    name: row.name ?? {},
    title: row.title ?? {},
    description: row.description ?? {},
    detailed_info: row.detailed_info ?? {},
    images: Array.isArray(row.images) ? row.images : [],
    attributes: row.attributes ?? {},
    variants: Array.isArray(row.variants) ? row.variants : [],
    hoodie_validation: row.hoodie_validation ?? null,
  };
}

export const ProductModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS products (
        id                BIGSERIAL PRIMARY KEY,
        slug              VARCHAR(160) NOT NULL UNIQUE,
        name              JSONB NOT NULL DEFAULT '{}'::jsonb,
        title             JSONB NOT NULL DEFAULT '{}'::jsonb,
        description       JSONB NOT NULL DEFAULT '{}'::jsonb,
        detailed_info     JSONB NOT NULL DEFAULT '{}'::jsonb,
        thumbnail_url     TEXT NOT NULL DEFAULT '',
        thumbnail_id      BIGINT,
        source_image_url  TEXT NOT NULL DEFAULT '',
        source_media_id   BIGINT,
        images            JSONB NOT NULL DEFAULT '[]'::jsonb,
        price             DOUBLE PRECISION NOT NULL DEFAULT 0,
        discount_price    DOUBLE PRECISION,
        stock_quantity    INT NOT NULL DEFAULT 0,
        category_id       BIGINT REFERENCES categories(id) ON DELETE SET NULL,
        product_type      VARCHAR(80) NOT NULL DEFAULT '',
        subcategory       VARCHAR(100) NOT NULL DEFAULT '',
        attributes        JSONB NOT NULL DEFAULT '{}'::jsonb,
        variants          JSONB NOT NULL DEFAULT '[]'::jsonb,
        rating            DOUBLE PRECISION NOT NULL DEFAULT 0,
        reviews_count     INT NOT NULL DEFAULT 0,
        status            VARCHAR(20) NOT NULL DEFAULT 'enable',
        hoodie_validation JSONB,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE products ADD COLUMN IF NOT EXISTS slug              VARCHAR(160);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS name              JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS title             JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS description       JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS detailed_info     JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS thumbnail_url     TEXT NOT NULL DEFAULT '';
      ALTER TABLE products ADD COLUMN IF NOT EXISTS thumbnail_id      BIGINT;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS source_image_url  TEXT NOT NULL DEFAULT '';
      ALTER TABLE products ADD COLUMN IF NOT EXISTS source_media_id   BIGINT;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS images            JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS price             DOUBLE PRECISION NOT NULL DEFAULT 0;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS discount_price    DOUBLE PRECISION;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_quantity    INT NOT NULL DEFAULT 0;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS rating            DOUBLE PRECISION NOT NULL DEFAULT 0;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS reviews_count     INT NOT NULL DEFAULT 0;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS category_id       BIGINT REFERENCES categories(id) ON DELETE SET NULL;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS product_type      VARCHAR(80) NOT NULL DEFAULT '';
      ALTER TABLE products ADD COLUMN IF NOT EXISTS subcategory       VARCHAR(100) NOT NULL DEFAULT '';
      ALTER TABLE products ADD COLUMN IF NOT EXISTS attributes        JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS variants          JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS status            VARCHAR(20) NOT NULL DEFAULT 'enable';
      ALTER TABLE products ADD COLUMN IF NOT EXISTS hoodie_validation JSONB;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW();
      ALTER TABLE products ADD COLUMN IF NOT EXISTS updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW();
      CREATE INDEX IF NOT EXISTS idx_products_category_id ON products (category_id);
      CREATE INDEX IF NOT EXISTS idx_products_status ON products (status);
      CREATE INDEX IF NOT EXISTS idx_products_type ON products (LOWER(product_type));
      CREATE INDEX IF NOT EXISTS idx_products_subcategory ON products (LOWER(subcategory));
    `);
  },

  async list(filters: {
    onlyEnabled?: boolean;
    categoryId?: number;
    categorySlug?: string;
    productType?: string;
    subcategory?: string;
    search?: string;
    page: number;
    limit: number;
    userId?: string;
    sortBy?: string;
    sortDir?: "asc" | "desc";
    minPrice?: number;
    maxPrice?: number;
    /** Exact star bucket 1-5 */
    rating?: number;
  }): Promise<{ items: ProductRecord[]; total: number }> {
    // Reusable QueryBuilder — same pattern as Go internal/utils/query
    const qb = QueryBuilder.fromParams(
      {
        page: filters.page,
        limit: filters.limit,
        search: filters.search,
        sortBy: filters.sortBy ?? "p.created_at",
        sortDir: filters.sortDir,
        minPrice: filters.minPrice,
        maxPrice: filters.maxPrice,
      },
      {
        defaultSortBy: "p.created_at",
        defaultSortDir: "desc",
        allowedSortFields: [
          "p.created_at",
          "p.updated_at",
          "p.price",
          "p.discount_price",
          "p.stock_quantity",
          "p.rating",
          "p.reviews_count",
          "p.slug",
          "created_at",
          "price",
          "id",
        ],
      },
    );

    if (filters.onlyEnabled) {
      qb.exact("p.status", "enable");
    }
    qb.exact("p.category_id", filters.categoryId);
    qb.exactILike("c.slug", filters.categorySlug);
    qb.exactILike("p.product_type", filters.productType);
    qb.exactILike("p.subcategory", filters.subcategory);
    qb.priceRange("p.price");
    // Exact star filter: rating floor match when `rating` query param is set (1-5)
    if (filters.rating !== undefined && filters.rating !== null) {
      const r = Number(filters.rating);
      if (Number.isFinite(r) && r >= 1 && r <= 5) {
        // floor(rating) = r  =>  rating >= r AND rating < r+1  (5 includes 5.0)
        if (r >= 5) {
          qb.where("p.rating >= ?", 5);
        } else {
          qb.where("p.rating >= ? AND p.rating < ?", r, r + 1);
        }
      }
    }
    qb.search(["p.slug", "p.product_type", "p.subcategory"], {
      jsonbFields: ["p.name", "p.title"],
    });

    const built = qb.build();

    const countResult = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       ${built.where}`,
      built.values,
    );
    const total = Number(countResult.rows[0]?.count ?? 0);

    // is_liked needs an extra bind after filter values, before LIMIT/OFFSET
    let userSelect = "FALSE AS is_liked";
    const selectValues = [...built.values];
    if (filters.userId) {
      selectValues.push(filters.userId);
      const userPh = `$${selectValues.length}`;
      userSelect = `EXISTS(SELECT 1 FROM product_likes pl_u WHERE pl_u.product_id = p.id AND pl_u.user_id = ${userPh}) AS is_liked`;
    }
    selectValues.push(filters.limit, built.pagination.offset);
    const limitPh = `$${selectValues.length - 1}`;
    const offsetPh = `$${selectValues.length}`;

    const { rows } = await query<ProductRecord>(
      `SELECT
         p.*,
         c.slug AS category_slug,
         c.name AS category_name,
         c.status AS category_status,
         (SELECT COUNT(*)::int FROM product_likes pl WHERE pl.product_id = p.id) AS likes_count,
         (SELECT COUNT(*)::int FROM product_comments pc WHERE pc.product_id = p.id) AS comments_count,
         ${userSelect}
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       ${built.where}
       ${built.orderClause}
       LIMIT ${limitPh} OFFSET ${offsetPh}`,
      selectValues,
    );

    return { items: rows.map(mapProduct), total };
  },

  async findByIdOrSlug(
    idOrSlug: string,
    options: { onlyEnabled?: boolean; userId?: string } = {},
  ): Promise<ProductRecord | null> {
    const isNumeric = /^\d+$/.test(idOrSlug);
    const conditions = [isNumeric ? "p.id = $1" : "LOWER(p.slug) = LOWER($1)"];
    if (options.onlyEnabled) conditions.push("p.status = 'enable'");

    const params: unknown[] = [isNumeric ? Number(idOrSlug) : idOrSlug];
    const userSelect = options.userId
      ? "EXISTS(SELECT 1 FROM product_likes pl_u WHERE pl_u.product_id = p.id AND pl_u.user_id = $2) AS is_liked"
      : "FALSE AS is_liked";
    if (options.userId) params.push(options.userId);

    const { rows } = await query<ProductRecord>(
      `SELECT
         p.*,
         c.slug AS category_slug,
         c.name AS category_name,
         c.status AS category_status,
         (SELECT COUNT(*)::int FROM product_likes pl WHERE pl.product_id = p.id) AS likes_count,
         (SELECT COUNT(*)::int FROM product_comments pc WHERE pc.product_id = p.id) AS comments_count,
         ${userSelect}
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       WHERE ${conditions.join(" AND ")}
       LIMIT 1`,
      params,
    );

    return rows[0] ? mapProduct(rows[0]) : null;
  },

  async findExistingIds(ids: number[]): Promise<number[]> {
    if (ids.length === 0) return [];
    const { rows } = await query<{ id: number | string }>(
      "SELECT id FROM products WHERE id = ANY($1::bigint[])",
      [ids],
    );
    return rows.map((r) => Number(r.id));
  },

  async create(input: {
    slug: string;
    name: LocalizedString;
    title: LocalizedString;
    description: LocalizedString;
    detailedInfo?: ProductDetailedInfo;
    thumbnailUrl?: string;
    thumbnailId?: number | null;
    sourceImageUrl?: string;
    sourceMediaId?: number | null;
    images?: ProductImageItem[];
    price: number;
    discountPrice?: number | null;
    stockQuantity?: number;
    rating?: number;
    reviewsCount?: number;
    categoryId?: number | null;
    productType: string;
    subcategory?: string;
    attributes?: Record<string, string>;
    variants?: ProductVariant[];
    status?: EntityStatus;
    hoodieValidation?: HoodieValidationResult | null;
  }): Promise<ProductRecord> {
    const { rows } = await query<{ id: number | string }>(
      `INSERT INTO products (
        slug, name, title, description, detailed_info,
        thumbnail_url, thumbnail_id, source_image_url, source_media_id,
        images, price, discount_price,
        stock_quantity, rating, reviews_count,
        category_id, product_type, subcategory,
        attributes, variants, status, hoodie_validation
      )
      VALUES (
        LOWER($1), $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb,
        $6, $7, $8, $9,
        $10::jsonb, $11, $12,
        $13, $14, $15,
        $16, $17, $18,
        $19::jsonb, $20::jsonb, $21, $22::jsonb
      )
      RETURNING id`,
      [
        input.slug,
        JSON.stringify(input.name),
        JSON.stringify(input.title),
        JSON.stringify(input.description),
        JSON.stringify(input.detailedInfo ?? {}),
        input.thumbnailUrl ?? "",
        input.thumbnailId ?? null,
        input.sourceImageUrl ?? input.thumbnailUrl ?? "",
        input.sourceMediaId ?? input.thumbnailId ?? null,
        JSON.stringify(input.images ?? []),
        input.price,
        input.discountPrice ?? null,
        input.stockQuantity ?? 0,
        Math.min(5, Math.max(0, Number(input.rating ?? 0))),
        Math.max(0, Number(input.reviewsCount ?? 0)),
        input.categoryId ?? null,
        input.productType,
        input.subcategory ?? "",
        JSON.stringify(input.attributes ?? {}),
        JSON.stringify(input.variants ?? []),
        input.status ?? "enable",
        input.hoodieValidation ? JSON.stringify(input.hoodieValidation) : null,
      ],
    );

    const created = await this.findByIdOrSlug(String(rows[0].id));
    return created!;
  },

  async update(
    id: number,
    input: Partial<{
      slug: string;
      name: LocalizedString;
      title: LocalizedString;
      description: LocalizedString;
      detailedInfo: ProductDetailedInfo;
      thumbnailUrl: string;
      thumbnailId: number | null;
      sourceImageUrl: string;
      sourceMediaId: number | null;
      images: ProductImageItem[];
      price: number;
      discountPrice: number | null;
      stockQuantity: number;
      rating: number;
      reviewsCount: number;
      categoryId: number | null;
      productType: string;
      subcategory: string;
      attributes: Record<string, string>;
      variants: ProductVariant[];
      status: EntityStatus;
      hoodieValidation: HoodieValidationResult | null;
    }>,
  ): Promise<ProductRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [id];
    let idx = 2;

    const pushPlain = (col: string, val: unknown) => {
      fields.push(`${col} = $${idx++}`);
      values.push(val);
    };
    const pushJson = (col: string, val: unknown) => {
      fields.push(`${col} = $${idx++}::jsonb`);
      values.push(val === null ? null : JSON.stringify(val));
    };

    if (input.slug !== undefined) {
      fields.push(`slug = LOWER($${idx++})`);
      values.push(input.slug);
    }
    const pushJsonMerge = (col: string, val: unknown) => {
      fields.push(`${col} = products.${col} || $${idx++}::jsonb`);
      values.push(JSON.stringify(val ?? {}));
    };
    if (input.name !== undefined) pushJsonMerge("name", input.name);
    if (input.title !== undefined) pushJsonMerge("title", input.title);
    if (input.description !== undefined) pushJsonMerge("description", input.description);
    if (input.detailedInfo !== undefined) pushJson("detailed_info", input.detailedInfo);
    if (input.thumbnailUrl !== undefined) pushPlain("thumbnail_url", input.thumbnailUrl);
    if (input.thumbnailId !== undefined) pushPlain("thumbnail_id", input.thumbnailId);
    if (input.sourceImageUrl !== undefined) pushPlain("source_image_url", input.sourceImageUrl);
    if (input.sourceMediaId !== undefined) pushPlain("source_media_id", input.sourceMediaId);
    if (input.images !== undefined) pushJson("images", input.images);
    if (input.price !== undefined) pushPlain("price", input.price);
    if (input.discountPrice !== undefined) pushPlain("discount_price", input.discountPrice);
    if (input.stockQuantity !== undefined) pushPlain("stock_quantity", input.stockQuantity);
    if (input.rating !== undefined) {
      pushPlain("rating", Math.min(5, Math.max(0, Number(input.rating))));
    }
    if (input.reviewsCount !== undefined) {
      pushPlain("reviews_count", Math.max(0, Number(input.reviewsCount)));
    }
    if (input.categoryId !== undefined) pushPlain("category_id", input.categoryId);
    if (input.productType !== undefined) pushPlain("product_type", input.productType);
    if (input.subcategory !== undefined) pushPlain("subcategory", input.subcategory);
    if (input.attributes !== undefined) pushJson("attributes", input.attributes);
    if (input.variants !== undefined) pushJson("variants", input.variants);
    if (input.status !== undefined) pushPlain("status", input.status);
    if (input.hoodieValidation !== undefined) pushJson("hoodie_validation", input.hoodieValidation);

    if (fields.length === 0) return this.findByIdOrSlug(String(id));
    fields.push("updated_at = NOW()");

    await query(`UPDATE products SET ${fields.join(", ")} WHERE id = $1`, values);
    return this.findByIdOrSlug(String(id));
  },

  async delete(id: number): Promise<boolean> {
    const res = await query("DELETE FROM products WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },
};
