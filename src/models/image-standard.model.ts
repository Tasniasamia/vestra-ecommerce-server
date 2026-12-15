import { query } from "../config/db";

export type BackgroundRequirement = "clean_neutral" | "white" | "studio" | "any";
export type ImageStandardRole = "source_product" | "generated_model_thumbnail" | "any";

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
  image_role: ImageStandardRole;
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
  imageRole?: ImageStandardRole;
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
    image_role: (row.image_role || "source_product") as ImageStandardRole,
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
        image_role              VARCHAR(40) NOT NULL DEFAULT 'source_product',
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
      ALTER TABLE image_standards ADD COLUMN IF NOT EXISTS image_role VARCHAR(40) NOT NULL DEFAULT 'source_product';
      CREATE INDEX IF NOT EXISTS idx_image_standards_type ON image_standards (LOWER(product_type));
      CREATE INDEX IF NOT EXISTS idx_image_standards_role ON image_standards (image_role);
      CREATE INDEX IF NOT EXISTS idx_image_standards_category ON image_standards (category_id);
      CREATE INDEX IF NOT EXISTS idx_image_standards_active ON image_standards (is_active);
    `);
  },

  async seedDefaults(): Promise<void> {
    const defaults: UpsertImageStandardInput[] = [
      {
        name: "Hoodie E-Commerce Standard",
        description:
          "Exactly one front-facing hoodie fully visible on a clean white or neutral studio background, without human models or unrelated items.",
        productType: "Hoodie",
        imageRole: "source_product",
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
      },
      {
        name: "Hoodie Model Try-On Standard",
        description:
          "Generated model image showing a person wearing the exact source hoodie on the upper body, matching color, pattern, and print on a clean studio background.",
        productType: "Hoodie",
        imageRole: "generated_model_thumbnail",
        isActive: true,
        requiredProductCount: 1,
        allowedAngles: ["front", "angled"],
        allowHumanModel: true,
        backgroundRequirement: "studio",
        requireFullVisibility: true,
        aspectRatio: "any",
        aspectRatioTolerance: 0.4,
        minWidth: 400,
        minHeight: 400,
        allowedObjects: ["hoodie", "human model", "complementary bottoms"],
        forbiddenObjects: ["watermark", "distorted hands", "wrong product substitution", "cluttered background"],
        customRules: [
          "The hoodie must match the original source hoodie's color, logo, print, and design without redesign.",
          "Human model wears the hoodie naturally on the upper body with clear visibility.",
        ],
        mandatoryRules: ["correct_product", "product_count", "full_visibility", "background"],
        referenceImages: [],
        minConfidence: 0.68,
      },
      {
        name: "T-Shirt Source Standard",
        description: "Single front-facing T-shirt fully visible on a clean studio background.",
        productType: "T-Shirt",
        imageRole: "source_product",
        isActive: true,
        requiredProductCount: 1,
        allowedAngles: ["front"],
        allowHumanModel: false,
        backgroundRequirement: "clean_neutral",
        requireFullVisibility: true,
        aspectRatio: "any",
        aspectRatioTolerance: 0.3,
        minWidth: 400,
        minHeight: 400,
        allowedObjects: ["t-shirt"],
        forbiddenObjects: ["multiple garments", "hanger", "watermark", "cluttered room"],
        customRules: ["Entire T-shirt must be clear and properly lit."],
        mandatoryRules: ["correct_product", "product_count", "full_visibility", "human_model", "background"],
        minConfidence: 0.7,
      },
      {
        name: "T-Shirt Model Try-On Standard",
        description: "Editorial model wearing the exact source T-shirt on upper body with clean studio background.",
        productType: "T-Shirt",
        imageRole: "generated_model_thumbnail",
        isActive: true,
        requiredProductCount: 1,
        allowedAngles: ["front", "angled"],
        allowHumanModel: true,
        backgroundRequirement: "studio",
        requireFullVisibility: true,
        aspectRatio: "any",
        minWidth: 400,
        minHeight: 400,
        allowedObjects: ["t-shirt", "human model"],
        forbiddenObjects: ["watermark", "wrong product substitution"],
        customRules: ["T-shirt must faithfully preserve the original color, graphic, and neckline."],
        mandatoryRules: ["correct_product", "full_visibility", "background"],
        minConfidence: 0.68,
      },
      {
        name: "Jeans Source Standard",
        description: "Single pair of jeans fully visible from waistband to cuffs on a clean background.",
        productType: "Jeans",
        imageRole: "source_product",
        isActive: true,
        requiredProductCount: 1,
        allowedAngles: ["front"],
        allowHumanModel: false,
        backgroundRequirement: "clean_neutral",
        requireFullVisibility: true,
        aspectRatio: "any",
        minWidth: 400,
        minHeight: 400,
        allowedObjects: ["jeans"],
        forbiddenObjects: ["unrelated clothing", "cluttered background", "watermark"],
        customRules: ["Both legs, waistband, and wash texture must be clearly visible."],
        mandatoryRules: ["correct_product", "product_count", "full_visibility", "background"],
        minConfidence: 0.7,
      },
      {
        name: "Jeans Model Try-On Standard",
        description: "Model wearing the exact source jeans from waist down with clean editorial framing.",
        productType: "Jeans",
        imageRole: "generated_model_thumbnail",
        isActive: true,
        requiredProductCount: 1,
        allowedAngles: ["front", "angled", "side"],
        allowHumanModel: true,
        backgroundRequirement: "studio",
        requireFullVisibility: true,
        aspectRatio: "any",
        minWidth: 400,
        minHeight: 400,
        allowedObjects: ["jeans", "human model", "footwear"],
        forbiddenObjects: ["watermark", "wrong product substitution"],
        customRules: ["Jeans wash, cut, stitching, and pockets must match the source jeans."],
        mandatoryRules: ["correct_product", "full_visibility", "background"],
        minConfidence: 0.68,
      },
      {
        name: "Shoes Source Standard",
        description: "Clear product shot showing one shoe or one matching pair on a clean background.",
        productType: "Shoes",
        imageRole: "source_product",
        isActive: true,
        requiredProductCount: 1,
        allowedAngles: ["side", "angled", "front"],
        allowHumanModel: false,
        backgroundRequirement: "clean_neutral",
        requireFullVisibility: true,
        aspectRatio: "any",
        minWidth: 400,
        minHeight: 400,
        allowedObjects: ["shoes", "sneakers", "laces"],
        forbiddenObjects: ["unrelated objects", "cluttered room", "watermark"],
        customRules: ["Entire shoe from toe box to heel must be visible and sharp."],
        mandatoryRules: ["correct_product", "full_visibility", "background", "no_unrelated_objects"],
        minConfidence: 0.7,
      },
      {
        name: "Shoes Model Try-On Standard",
        description: "Model wearing the exact source shoes on both feet with clear lower-leg studio framing.",
        productType: "Shoes",
        imageRole: "generated_model_thumbnail",
        isActive: true,
        requiredProductCount: 1,
        allowedAngles: ["side", "angled", "front"],
        allowHumanModel: true,
        backgroundRequirement: "studio",
        requireFullVisibility: true,
        aspectRatio: "any",
        minWidth: 400,
        minHeight: 400,
        allowedObjects: ["shoes", "human model", "trousers"],
        forbiddenObjects: ["watermark", "wrong shoe substitution"],
        customRules: ["Shoes worn on feet must match silhouette, sole, and colorway of the source shoes."],
        mandatoryRules: ["correct_product", "full_visibility", "background"],
        minConfidence: 0.68,
      },
      {
        name: "Sunglasses Source & Try-On",
        description: "One pair of sunglasses clearly visible on neutral background.",
        productType: "Sunglasses",
        imageRole: "source_product",
        isActive: true,
        requiredProductCount: 1,
        allowedAngles: ["front", "angled"],
        allowHumanModel: false,
        backgroundRequirement: "clean_neutral",
        requireFullVisibility: true,
        aspectRatio: "any",
        minWidth: 400,
        minHeight: 400,
        allowedObjects: ["sunglasses"],
        forbiddenObjects: ["watermark", "cluttered background"],
        customRules: ["Frames and lenses must be crisp without heavy glare obscuring design."],
        mandatoryRules: ["correct_product", "product_count", "full_visibility", "background"],
        minConfidence: 0.7,
      },
      {
        name: "Sunglasses Model Try-On Standard",
        description: "Close portrait of model wearing the exact source sunglasses properly over eyes.",
        productType: "Sunglasses",
        imageRole: "generated_model_thumbnail",
        isActive: true,
        requiredProductCount: 1,
        allowedAngles: ["front", "angled"],
        allowHumanModel: true,
        backgroundRequirement: "studio",
        requireFullVisibility: true,
        aspectRatio: "any",
        minWidth: 400,
        minHeight: 400,
        allowedObjects: ["sunglasses", "human model"],
        forbiddenObjects: ["watermark", "wrong frame shape"],
        customRules: ["Frame shape, bridge, temple, and lens tint must match source sunglasses."],
        mandatoryRules: ["correct_product", "full_visibility", "background"],
        minConfidence: 0.68,
      },
      {
        name: "Watch Source Standard",
        description: "Single watch clearly photographed on clean studio surface.",
        productType: "Watch",
        imageRole: "source_product",
        isActive: true,
        requiredProductCount: 1,
        allowedAngles: ["front", "angled"],
        allowHumanModel: false,
        backgroundRequirement: "clean_neutral",
        requireFullVisibility: true,
        aspectRatio: "any",
        minWidth: 400,
        minHeight: 400,
        allowedObjects: ["watch"],
        forbiddenObjects: ["watermark", "cluttered background"],
        customRules: ["Dial, bezel, and strap/bracelet must be sharply visible."],
        mandatoryRules: ["correct_product", "product_count", "full_visibility", "background"],
        minConfidence: 0.7,
      },
      {
        name: "Watch Model Try-On Standard",
        description: "Styled editorial wrist shot showing the exact source watch worn naturally on the wrist.",
        productType: "Watch",
        imageRole: "generated_model_thumbnail",
        isActive: true,
        requiredProductCount: 1,
        allowedAngles: ["front", "angled"],
        allowHumanModel: true,
        backgroundRequirement: "studio",
        requireFullVisibility: true,
        aspectRatio: "any",
        minWidth: 400,
        minHeight: 400,
        allowedObjects: ["watch", "human model"],
        forbiddenObjects: ["watermark", "wrong watch design"],
        customRules: ["Watch dial, case, and strap must match the original source watch accurately."],
        mandatoryRules: ["correct_product", "full_visibility", "background"],
        minConfidence: 0.68,
      },
      {
        name: "Bag Source Standard",
        description: "Single bag clearly photographed on a clean neutral studio background.",
        productType: "Bag",
        imageRole: "source_product",
        isActive: true,
        requiredProductCount: 1,
        allowedAngles: ["front", "angled", "side"],
        allowHumanModel: false,
        backgroundRequirement: "clean_neutral",
        requireFullVisibility: true,
        aspectRatio: "any",
        minWidth: 400,
        minHeight: 400,
        allowedObjects: ["bag", "strap"],
        forbiddenObjects: ["watermark", "cluttered background"],
        customRules: ["Bag silhouette, hardware, and strap must be completely visible."],
        mandatoryRules: ["correct_product", "product_count", "full_visibility", "background"],
        minConfidence: 0.7,
      },
      {
        name: "Bag Model Try-On Standard",
        description: "Editorial model holding or carrying the exact source bag over the shoulder.",
        productType: "Bag",
        imageRole: "generated_model_thumbnail",
        isActive: true,
        requiredProductCount: 1,
        allowedAngles: ["front", "angled", "side"],
        allowHumanModel: true,
        backgroundRequirement: "studio",
        requireFullVisibility: true,
        aspectRatio: "any",
        minWidth: 400,
        minHeight: 400,
        allowedObjects: ["bag", "human model"],
        forbiddenObjects: ["watermark", "wrong bag substitution"],
        customRules: ["Bag shape, material, color, and hardware must faithfully match the original image."],
        mandatoryRules: ["correct_product", "full_visibility", "background"],
        minConfidence: 0.68,
      },
    ];

    for (const def of defaults) {
      const existing = await query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM image_standards
         WHERE LOWER(product_type) = LOWER($1) AND image_role = $2`,
        [def.productType, def.imageRole ?? "source_product"],
      );
      if ((existing.rows[0]?.cnt ?? 0) === 0) {
        await this.create(def);
      }
    }
  },

  async list(
    filters: {
      productType?: string;
      categoryId?: number;
      imageRole?: ImageStandardRole;
      onlyActive?: boolean;
    } = {},
  ): Promise<ImageStandardRecord[]> {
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
    if (filters.imageRole) {
      conditions.push(`s.image_role = $${idx++}`);
      values.push(filters.imageRole);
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
       ORDER BY s.is_active DESC, LOWER(s.product_type) ASC, s.image_role ASC, s.id DESC`,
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
   * Resolves the highest-priority active standard for a product + image role:
   * 1. Exact match on (product_type + category_id + image_role)
   * 2. Match on (product_type + image_role + NULL category)
   * 3. Match on (product_type + 'any' role)
   */
  async resolveForProduct(
    productType: string,
    categoryId?: number | null,
    imageRole: ImageStandardRole = "source_product",
  ): Promise<ImageStandardRecord | null> {
    const { rows } = await query<ImageStandardRecord>(
      `SELECT s.*, c.slug AS category_slug
       FROM image_standards s
       LEFT JOIN categories c ON c.id = s.category_id
       WHERE s.is_active = TRUE
         AND LOWER(s.product_type) = LOWER($1)
         AND (s.image_role = $3 OR s.image_role = 'any')
       ORDER BY
         CASE WHEN s.image_role = $3 THEN 0 ELSE 1 END ASC,
         CASE
           WHEN $2::bigint IS NOT NULL AND s.category_id = $2::bigint THEN 0
           WHEN s.category_id IS NULL THEN 1
           ELSE 2
         END ASC,
         s.updated_at DESC
       LIMIT 1`,
      [productType.trim(), categoryId ?? null, imageRole],
    );
    return rows[0] ? mapStandard(rows[0]) : null;
  },

  async create(input: UpsertImageStandardInput): Promise<ImageStandardRecord> {
    const { rows } = await query<{ id: number }>(
      `INSERT INTO image_standards (
        name, description, category_id, product_type, image_role, is_active,
        required_product_count, allowed_angles, allow_human_model,
        background_requirement, require_full_visibility,
        aspect_ratio, aspect_ratio_tolerance, min_width, min_height,
        allowed_objects, forbidden_objects, custom_rules, mandatory_rules,
        reference_images, min_confidence
      )
      VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8::jsonb, $9,
        $10, $11,
        $12, $13, $14, $15,
        $16::jsonb, $17::jsonb, $18::jsonb, $19::jsonb,
        $20::jsonb, $21
      )
      RETURNING id`,
      [
        input.name.trim(),
        input.description?.trim() ?? "",
        input.categoryId ?? null,
        input.productType.trim(),
        input.imageRole ?? "source_product",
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
    if (input.imageRole !== undefined) add("image_role", input.imageRole);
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
