import { query } from "../config/db";

export type BackgroundRequirement = "clean_neutral" | "white" | "studio" | "any";

export interface ReferenceImageItem {
  media_id?: number | null;
  url: string;
  label?: string;
}

export interface ImageStandardRecord {
  id: number;
  name: string;
  description: string;
  category_id: number | null;
  category_slug?: string | null;
  product_type: string;
  version: number;
  is_active: boolean;
  required_product_count: number;
  allowed_angles: string[];
  allow_human_model: boolean;
  background_requirement: BackgroundRequirement;
  require_full_visibility: boolean;
  aspect_ratio: string;
  aspect_ratio_tolerance: number;
  min_width: number;
  min_height: number;
  allowed_objects: string[];
  forbidden_objects: string[];
  custom_rules: string[];
  mandatory_rules: string[];
  reference_images: ReferenceImageItem[];
  min_confidence: number;
  created_at: string;
  updated_at: string;
}

export interface UpsertImageStandardInput {
  name: string;
  description?: string;
  categoryId?: number | null;
  productType: string;
  isActive?: boolean;
  requiredProductCount?: number;
  allowedAngles?: string[];
  allowHumanModel?: boolean;
  backgroundRequirement?: BackgroundRequirement;
  requireFullVisibility?: boolean;
  aspectRatio?: string;
  aspectRatioTolerance?: number;
  minWidth?: number;
  minHeight?: number;
  allowedObjects?: string[];
  forbiddenObjects?: string[];
  customRules?: string[];
  mandatoryRules?: string[];
  referenceImages?: ReferenceImageItem[];
  minConfidence?: number;
}

function mapStandard(row: ImageStandardRecord): ImageStandardRecord {
  return {
    ...row,
    id: Number(row.id),
    category_id: row.category_id !== null ? Number(row.category_id) : null,
    version: Number(row.version ?? 1),
    is_active: Boolean(row.is_active),
    required_product_count: Number(row.required_product_count ?? 1),
    allowed_angles: Array.isArray(row.allowed_angles) ? row.allowed_angles : ["front"],
    allow_human_model: Boolean(row.allow_human_model),
    require_full_visibility: Boolean(row.require_full_visibility),
    aspect_ratio_tolerance: Number(row.aspect_ratio_tolerance ?? 0.15),
    min_width: Number(row.min_width ?? 400),
    min_height: Number(row.min_height ?? 400),
    allowed_objects: Array.isArray(row.allowed_objects) ? row.allowed_objects : [],
    forbidden_objects: Array.isArray(row.forbidden_objects) ? row.forbidden_objects : [],
    custom_rules: Array.isArray(row.custom_rules) ? row.custom_rules : [],
    mandatory_rules: Array.isArray(row.mandatory_rules) ? row.mandatory_rules : [],
    reference_images: Array.isArray(row.reference_images) ? row.reference_images : [],
    min_confidence: Number(row.min_confidence ?? 0.7),
  };
}

export const ImageStandardModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS image_standards (
        id                      BIGSERIAL PRIMARY KEY,
        name                    VARCHAR(140) NOT NULL,
        description             TEXT NOT NULL DEFAULT '',
        category_id             BIGINT REFERENCES categories(id) ON DELETE SET NULL,
        product_type            VARCHAR(80) NOT NULL,
        version                 INT NOT NULL DEFAULT 1,
        is_active               BOOLEAN NOT NULL DEFAULT TRUE,
        required_product_count  INT NOT NULL DEFAULT 1,
        allowed_angles          JSONB NOT NULL DEFAULT '["front"]'::jsonb,
        allow_human_model       BOOLEAN NOT NULL DEFAULT FALSE,
        background_requirement  VARCHAR(40) NOT NULL DEFAULT 'clean_neutral',
        require_full_visibility BOOLEAN NOT NULL DEFAULT TRUE,
        aspect_ratio            VARCHAR(20) NOT NULL DEFAULT '1:1',
        aspect_ratio_tolerance  DOUBLE PRECISION NOT NULL DEFAULT 0.15,
        min_width               INT NOT NULL DEFAULT 400,
        min_height              INT NOT NULL DEFAULT 400,
        allowed_objects         JSONB NOT NULL DEFAULT '[]'::jsonb,
        forbidden_objects       JSONB NOT NULL DEFAULT '[]'::jsonb,
        custom_rules            JSONB NOT NULL DEFAULT '[]'::jsonb,
        mandatory_rules         JSONB NOT NULL DEFAULT '["correct_product","product_count","full_visibility","background","no_unrelated_objects"]'::jsonb,
        reference_images        JSONB NOT NULL DEFAULT '[]'::jsonb,
        min_confidence          DOUBLE PRECISION NOT NULL DEFAULT 0.7,
        created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_image_standards_type ON image_standards (LOWER(product_type));
      CREATE INDEX IF NOT EXISTS idx_image_standards_category ON image_standards (category_id);
      CREATE INDEX IF NOT EXISTS idx_image_standards_active ON image_standards (is_active);
    `);
  },

  async seedDefaults(): Promise<void> {
    const existing = await query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM image_standards WHERE LOWER(product_type) = 'hoodie'`,
    );
    if ((existing.rows[0]?.cnt ?? 0) > 0) return;

    await this.create({
      name: "Hoodie E-Commerce Standard",
      description:
        "Exactly one front-facing hoodie fully visible on a clean white or neutral studio background, without human models or unrelated items.",
      productType: "Hoodie",
      isActive: true,
      requiredProductCount: 1,
      allowedAngles: ["front"],
      allowHumanModel: false,
      backgroundRequirement: "clean_neutral",
      requireFullVisibility: true,
      aspectRatio: "1:1",
      aspectRatioTolerance: 0.25,
      minWidth: 400,
      minHeight: 400,
      allowedObjects: ["hoodie", "drawstrings", "zipper"],
      forbiddenObjects: [
        "multiple garments",
        "hanger",
        "human model",
        "text watermark",
        "cluttered room",
        "unrelated accessories",
      ],
      customRules: [
        "Professional e-commerce product photography with crisp lighting.",
        "Entire hoodie from hood to hem and both sleeves must be clearly visible.",
      ],
      mandatoryRules: [
        "correct_product",
        "product_count",
        "full_visibility",
        "human_model",
        "background",
        "no_unrelated_objects",
      ],
      referenceImages: [],
      minConfidence: 0.7,
    });
  },

  async list(filters: { productType?: string; categoryId?: number; onlyActive?: boolean } = {}): Promise<ImageStandardRecord[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    if (filters.productType) {
      conditions.push(`LOWER(s.product_type) = LOWER($${idx++})`);
      values.push(filters.productType.trim());
    }
    if (filters.categoryId) {
      conditions.push(`s.category_id = $${idx++}`);
      values.push(filters.categoryId);
    }
    if (filters.onlyActive) {
      conditions.push("s.is_active = TRUE");
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const { rows } = await query<ImageStandardRecord>(
      `SELECT s.*, c.slug AS category_slug
       FROM image_standards s
       LEFT JOIN categories c ON c.id = s.category_id
       ${where}
       ORDER BY s.is_active DESC, LOWER(s.product_type) ASC, s.id DESC`,
      values,
    );
    return rows.map(mapStandard);
  },

  async findById(id: number): Promise<ImageStandardRecord | null> {
    const { rows } = await query<ImageStandardRecord>(
      `SELECT s.*, c.slug AS category_slug
       FROM image_standards s
       LEFT JOIN categories c ON c.id = s.category_id
       WHERE s.id = $1
       LIMIT 1`,
      [id],
    );
    return rows[0] ? mapStandard(rows[0]) : null;
  },

  /**
   * Resolves the highest-priority active standard for a product:
   * 1. Exact match on (product_type + category_id)
   * 2. Match on product_type (global standard with category_id IS NULL)
   * 3. Any active match on product_type
   */
  async resolveForProduct(productType: string, categoryId?: number | null): Promise<ImageStandardRecord | null> {
    const { rows } = await query<ImageStandardRecord>(
      `SELECT s.*, c.slug AS category_slug
       FROM image_standards s
       LEFT JOIN categories c ON c.id = s.category_id
       WHERE s.is_active = TRUE
         AND LOWER(s.product_type) = LOWER($1)
       ORDER BY
         CASE
           WHEN $2::bigint IS NOT NULL AND s.category_id = $2::bigint THEN 0
           WHEN s.category_id IS NULL THEN 1
           ELSE 2
         END ASC,
         s.updated_at DESC
       LIMIT 1`,
      [productType.trim(), categoryId ?? null],
    );
    return rows[0] ? mapStandard(rows[0]) : null;
  },

  async create(input: UpsertImageStandardInput): Promise<ImageStandardRecord> {
    const { rows } = await query<{ id: number }>(
      `INSERT INTO image_standards (
        name, description, category_id, product_type, is_active,
        required_product_count, allowed_angles, allow_human_model,
        background_requirement, require_full_visibility,
        aspect_ratio, aspect_ratio_tolerance, min_width, min_height,
        allowed_objects, forbidden_objects, custom_rules, mandatory_rules,
        reference_images, min_confidence
      )
      VALUES (
        $1, $2, $3, $4, $5,
        $6, $7::jsonb, $8,
        $9, $10,
        $11, $12, $13, $14,
        $15::jsonb, $16::jsonb, $17::jsonb, $18::jsonb,
        $19::jsonb, $20
      )
      RETURNING id`,
      [
        input.name.trim(),
        input.description?.trim() ?? "",
        input.categoryId ?? null,
        input.productType.trim(),
        input.isActive ?? true,
        input.requiredProductCount ?? 1,
        JSON.stringify(input.allowedAngles ?? ["front"]),
        input.allowHumanModel ?? false,
        input.backgroundRequirement ?? "clean_neutral",
        input.requireFullVisibility ?? true,
        input.aspectRatio ?? "1:1",
        input.aspectRatioTolerance ?? 0.2,
        input.minWidth ?? 400,
        input.minHeight ?? 400,
        JSON.stringify(input.allowedObjects ?? []),
        JSON.stringify(input.forbiddenObjects ?? []),
        JSON.stringify(input.customRules ?? []),
        JSON.stringify(
          input.mandatoryRules ?? [
            "correct_product",
            "product_count",
            "full_visibility",
            "background",
            "no_unrelated_objects",
          ],
        ),
        JSON.stringify(input.referenceImages ?? []),
        input.minConfidence ?? 0.7,
      ],
    );
    const created = await this.findById(Number(rows[0].id));
    return created!;
  },

  async update(id: number, input: Partial<UpsertImageStandardInput>): Promise<ImageStandardRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [id];
    let idx = 2;

    const add = (col: string, val: unknown, cast = "") => {
      fields.push(`${col} = $${idx++}${cast}`);
      values.push(val);
    };

    if (input.name !== undefined) add("name", input.name.trim());
    if (input.description !== undefined) add("description", input.description.trim());
    if (input.categoryId !== undefined) add("category_id", input.categoryId);
    if (input.productType !== undefined) add("product_type", input.productType.trim());
    if (input.isActive !== undefined) add("is_active", input.isActive);
    if (input.requiredProductCount !== undefined) add("required_product_count", input.requiredProductCount);
    if (input.allowedAngles !== undefined) add("allowed_angles", JSON.stringify(input.allowedAngles), "::jsonb");
    if (input.allowHumanModel !== undefined) add("allow_human_model", input.allowHumanModel);
    if (input.backgroundRequirement !== undefined) add("background_requirement", input.backgroundRequirement);
    if (input.requireFullVisibility !== undefined) add("require_full_visibility", input.requireFullVisibility);
    if (input.aspectRatio !== undefined) add("aspect_ratio", input.aspectRatio);
    if (input.aspectRatioTolerance !== undefined) add("aspect_ratio_tolerance", input.aspectRatioTolerance);
    if (input.minWidth !== undefined) add("min_width", input.minWidth);
    if (input.minHeight !== undefined) add("min_height", input.minHeight);
    if (input.allowedObjects !== undefined) add("allowed_objects", JSON.stringify(input.allowedObjects), "::jsonb");
    if (input.forbiddenObjects !== undefined) add("forbidden_objects", JSON.stringify(input.forbiddenObjects), "::jsonb");
    if (input.customRules !== undefined) add("custom_rules", JSON.stringify(input.customRules), "::jsonb");
    if (input.mandatoryRules !== undefined) add("mandatory_rules", JSON.stringify(input.mandatoryRules), "::jsonb");
    if (input.referenceImages !== undefined) add("reference_images", JSON.stringify(input.referenceImages), "::jsonb");
    if (input.minConfidence !== undefined) add("min_confidence", input.minConfidence);

    if (fields.length === 0) return this.findById(id);

    fields.push("version = version + 1", "updated_at = NOW()");
    await query(`UPDATE image_standards SET ${fields.join(", ")} WHERE id = $1`, values);
    return this.findById(id);
  },

  async setActive(id: number, isActive: boolean): Promise<ImageStandardRecord | null> {
    await query(`UPDATE image_standards SET is_active = $2, updated_at = NOW() WHERE id = $1`, [
      id,
      isActive,
    ]);
    return this.findById(id);
  },

  async remove(id: number): Promise<boolean> {
    const res = await query(`DELETE FROM image_standards WHERE id = $1`, [id]);
    return (res.rowCount ?? 0) > 0;
  },
};
