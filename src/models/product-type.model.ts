import { query } from "../config/db";

export type GenerationCategory =
  | "clothing"
  | "footwear"
  | "eyewear"
  | "wristwear"
  | "bag"
  | "accessory";

export interface ProductTypeRecord {
  id: number;
  name: string;
  generation_category: GenerationCategory;
  subcategories: string[];
  requires_subcategory: boolean;
  tryon_placement: string;
  is_active: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

const DEFAULT_PRODUCT_TYPES: Array<{
  name: string;
  generationCategory: GenerationCategory;
  subcategories: string[];
  requiresSubcategory: boolean;
  tryonPlacement: string;
  sortOrder: number;
}> = [
  {
    name: "Hoodie",
    generationCategory: "clothing",
    subcategories: ["Oversized Hoodie", "Zip-Up Hoodie", "Pullover Hoodie"],
    requiresSubcategory: true,
    tryonPlacement: "upper torso, shoulders, and arms",
    sortOrder: 1,
  },
  {
    name: "T-Shirt",
    generationCategory: "clothing",
    subcategories: ["Oversized T-Shirt", "Regular T-Shirt"],
    requiresSubcategory: true,
    tryonPlacement: "upper torso and shoulders",
    sortOrder: 2,
  },
  {
    name: "Jeans",
    generationCategory: "clothing",
    subcategories: ["Relaxed Jeans", "Straight Jeans", "Slim Jeans"],
    requiresSubcategory: false,
    tryonPlacement: "waist down over the legs",
    sortOrder: 3,
  },
  {
    name: "Pants",
    generationCategory: "clothing",
    subcategories: ["Trousers", "Cargo Pants", "Chinos"],
    requiresSubcategory: false,
    tryonPlacement: "waist down over the legs",
    sortOrder: 4,
  },
  {
    name: "Shoes",
    generationCategory: "footwear",
    subcategories: ["Sneakers", "Running Shoes", "Casual Shoes"],
    requiresSubcategory: true,
    tryonPlacement: "on both feet, styled with complementary trousers",
    sortOrder: 5,
  },
  {
    name: "Sneakers",
    generationCategory: "footwear",
    subcategories: ["Low-Top Sneakers", "High-Top Sneakers", "Runners"],
    requiresSubcategory: false,
    tryonPlacement: "on both feet in a natural standing pose",
    sortOrder: 6,
  },
  {
    name: "Sunglasses",
    generationCategory: "eyewear",
    subcategories: ["Acetate Frames", "Metal Frames", "Shield Sunglasses"],
    requiresSubcategory: false,
    tryonPlacement: "on the bridge of the nose over the eyes",
    sortOrder: 7,
  },
  {
    name: "Watch",
    generationCategory: "wristwear",
    subcategories: ["Chronograph", "Dress Watch", "Sport Watch"],
    requiresSubcategory: false,
    tryonPlacement: "worn cleanly on the wrist",
    sortOrder: 8,
  },
  {
    name: "Bag",
    generationCategory: "bag",
    subcategories: ["Crossbody Bag", "Tote Bag", "Leather Backpack"],
    requiresSubcategory: false,
    tryonPlacement: "held naturally or worn over the shoulder",
    sortOrder: 9,
  },
  {
    name: "Outerwear",
    generationCategory: "clothing",
    subcategories: ["Parka", "Fleece Jacket", "Shell Jacket", "Wool Coat"],
    requiresSubcategory: false,
    tryonPlacement: "upper torso and arms as an outer layer",
    sortOrder: 10,
  },
  {
    name: "Knitwear",
    generationCategory: "clothing",
    subcategories: ["Heavyweight Crew", "Cardigan", "Turtleneck"],
    requiresSubcategory: false,
    tryonPlacement: "upper torso and arms",
    sortOrder: 11,
  },
  {
    name: "Accessories",
    generationCategory: "accessory",
    subcategories: ["Cap", "Belt", "Scarf"],
    requiresSubcategory: false,
    tryonPlacement: "styled naturally on the model",
    sortOrder: 12,
  },
];

function mapRow(row: ProductTypeRecord): ProductTypeRecord {
  return {
    ...row,
    id: Number(row.id),
    subcategories: Array.isArray(row.subcategories) ? row.subcategories : [],
    requires_subcategory: Boolean(row.requires_subcategory),
    is_active: Boolean(row.is_active),
    sort_order: Number(row.sort_order ?? 0),
  };
}

export const ProductTypeModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS product_type_configs (
        id                   BIGSERIAL PRIMARY KEY,
        name                 VARCHAR(80) NOT NULL UNIQUE,
        generation_category  VARCHAR(40) NOT NULL DEFAULT 'accessory',
        subcategories        JSONB NOT NULL DEFAULT '[]'::jsonb,
        requires_subcategory BOOLEAN NOT NULL DEFAULT FALSE,
        tryon_placement      TEXT NOT NULL DEFAULT 'worn or carried naturally by the model',
        is_active            BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order           INT NOT NULL DEFAULT 0,
        created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_product_type_configs_name ON product_type_configs (LOWER(name));
    `);
  },

  async seedDefaults(): Promise<void> {
    for (const item of DEFAULT_PRODUCT_TYPES) {
      await query(
        `INSERT INTO product_type_configs (
          name, generation_category, subcategories, requires_subcategory, tryon_placement, sort_order
        )
        VALUES ($1, $2, $3::jsonb, $4, $5, $6)
        ON CONFLICT (name) DO NOTHING`,
        [
          item.name,
          item.generationCategory,
          JSON.stringify(item.subcategories),
          item.requiresSubcategory,
          item.tryonPlacement,
          item.sortOrder,
        ],
      );
    }
  },

  async list(onlyActive = true): Promise<ProductTypeRecord[]> {
    const where = onlyActive ? "WHERE is_active = TRUE" : "";
    const { rows } = await query<ProductTypeRecord>(
      `SELECT * FROM product_type_configs ${where} ORDER BY sort_order ASC, LOWER(name) ASC`,
    );
    return rows.map(mapRow);
  },

  async findByName(name: string): Promise<ProductTypeRecord | null> {
    const { rows } = await query<ProductTypeRecord>(
      `SELECT * FROM product_type_configs WHERE LOWER(name) = LOWER($1) LIMIT 1`,
      [name.trim()],
    );
    return rows[0] ? mapRow(rows[0]) : null;
  },

  async upsert(input: {
    name: string;
    generationCategory?: GenerationCategory;
    subcategories?: string[];
    requiresSubcategory?: boolean;
    tryonPlacement?: string;
    isActive?: boolean;
    sortOrder?: number;
  }): Promise<ProductTypeRecord> {
    const existing = await this.findByName(input.name);
    if (existing) {
      const { rows } = await query<ProductTypeRecord>(
        `UPDATE product_type_configs
         SET generation_category = COALESCE($2, generation_category),
             subcategories = COALESCE($3::jsonb, subcategories),
             requires_subcategory = COALESCE($4, requires_subcategory),
             tryon_placement = COALESCE($5, tryon_placement),
             is_active = COALESCE($6, is_active),
             sort_order = COALESCE($7, sort_order),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          existing.id,
          input.generationCategory ?? null,
          input.subcategories ? JSON.stringify(input.subcategories) : null,
          input.requiresSubcategory ?? null,
          input.tryonPlacement ?? null,
          input.isActive ?? null,
          input.sortOrder ?? null,
        ],
      );
      return mapRow(rows[0]);
    }

    const { rows } = await query<ProductTypeRecord>(
      `INSERT INTO product_type_configs (
        name, generation_category, subcategories, requires_subcategory, tryon_placement, is_active, sort_order
      )
      VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)
      RETURNING *`,
      [
        input.name.trim(),
        input.generationCategory ?? "accessory",
        JSON.stringify(input.subcategories ?? []),
        input.requiresSubcategory ?? false,
        input.tryonPlacement?.trim() || "worn or carried naturally by the model",
        input.isActive ?? true,
        input.sortOrder ?? 99,
      ],
    );
    return mapRow(rows[0]);
  },
};
