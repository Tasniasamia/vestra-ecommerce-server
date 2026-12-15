import { query } from "../config/db";

export type TryOnModelPreference = "male" | "female" | "any";

export type TryOnGenerationStatus =
  | "generating"
  | "generated"
  | "inspection_pending"
  | "inspection_approved"
  | "inspection_rejected"
  | "awaiting_admin_approval"
  | "approved"
  | "rejected"
  | "failed";

export interface VirtualTryOnRecord {
  id: number;
  product_id: number | null;
  source_media_id: number | null;
  source_image_url: string;
  source_inspection_id: number | null;
  generated_media_id: number | null;
  generated_image_url: string;
  generated_inspection_id: number | null;
  product_type: string;
  category_id: number | null;
  model_preference: TryOnModelPreference;
  generation_strategy: string;
  provider: string;
  model: string;
  prompt_summary: string;
  status: TryOnGenerationStatus;
  error_message: string;
  reviewed_by: string | null;
  review_note: string;
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

function mapTryOn(row: VirtualTryOnRecord): VirtualTryOnRecord {
  return {
    ...row,
    id: Number(row.id),
    product_id: row.product_id !== null ? Number(row.product_id) : null,
    source_media_id: row.source_media_id !== null ? Number(row.source_media_id) : null,
    source_inspection_id:
      row.source_inspection_id !== null ? Number(row.source_inspection_id) : null,
    generated_media_id:
      row.generated_media_id !== null ? Number(row.generated_media_id) : null,
    generated_inspection_id:
      row.generated_inspection_id !== null ? Number(row.generated_inspection_id) : null,
    category_id: row.category_id !== null ? Number(row.category_id) : null,
  };
}

export const VirtualTryOnModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS product_tryon_generations (
        id                      BIGSERIAL PRIMARY KEY,
        product_id              BIGINT REFERENCES products(id) ON DELETE SET NULL,
        source_media_id         BIGINT REFERENCES media(id) ON DELETE SET NULL,
        source_image_url        TEXT NOT NULL,
        source_inspection_id    BIGINT REFERENCES product_image_inspections(id) ON DELETE SET NULL,
        generated_media_id      BIGINT REFERENCES media(id) ON DELETE SET NULL,
        generated_image_url     TEXT NOT NULL DEFAULT '',
        generated_inspection_id BIGINT REFERENCES product_image_inspections(id) ON DELETE SET NULL,
        product_type            VARCHAR(80) NOT NULL,
        category_id             BIGINT REFERENCES categories(id) ON DELETE SET NULL,
        model_preference        VARCHAR(20) NOT NULL DEFAULT 'any',
        generation_strategy     VARCHAR(60) NOT NULL DEFAULT 'generic',
        provider                VARCHAR(40) NOT NULL DEFAULT 'none',
        model                   VARCHAR(120) NOT NULL DEFAULT '',
        prompt_summary          TEXT NOT NULL DEFAULT '',
        status                  VARCHAR(40) NOT NULL DEFAULT 'generating',
        error_message           TEXT NOT NULL DEFAULT '',
        reviewed_by             UUID REFERENCES users(id) ON DELETE SET NULL,
        review_note             TEXT NOT NULL DEFAULT '',
        reviewed_at             TIMESTAMPTZ,
        created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_tryon_product ON product_tryon_generations (product_id);
      CREATE INDEX IF NOT EXISTS idx_tryon_status ON product_tryon_generations (status);
      CREATE INDEX IF NOT EXISTS idx_tryon_source ON product_tryon_generations (source_image_url, product_type, model_preference);
    `);
  },

  async findActiveInFlight(input: {
    sourceImageUrl: string;
    productType: string;
    modelPreference: TryOnModelPreference;
  }): Promise<VirtualTryOnRecord | null> {
    const { rows } = await query<VirtualTryOnRecord>(
      `SELECT * FROM product_tryon_generations
       WHERE source_image_url = $1
         AND LOWER(product_type) = LOWER($2)
         AND model_preference = $3
         AND status IN ('generating', 'inspection_pending')
         AND created_at > NOW() - INTERVAL '3 minutes'
       ORDER BY id DESC
       LIMIT 1`,
      [input.sourceImageUrl, input.productType, input.modelPreference],
    );
    return rows[0] ? mapTryOn(rows[0]) : null;
  },

  async create(input: {
    productId?: number | null;
    sourceMediaId?: number | null;
    sourceImageUrl: string;
    sourceInspectionId?: number | null;
    productType: string;
    categoryId?: number | null;
    modelPreference: TryOnModelPreference;
    generationStrategy: string;
    provider: string;
    model: string;
    promptSummary: string;
    status?: TryOnGenerationStatus;
  }): Promise<VirtualTryOnRecord> {
    const { rows } = await query<VirtualTryOnRecord>(
      `INSERT INTO product_tryon_generations (
        product_id, source_media_id, source_image_url, source_inspection_id,
        product_type, category_id, model_preference, generation_strategy,
        provider, model, prompt_summary, status
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING *`,
      [
        input.productId ?? null,
        input.sourceMediaId ?? null,
        input.sourceImageUrl,
        input.sourceInspectionId ?? null,
        input.productType,
        input.categoryId ?? null,
        input.modelPreference,
        input.generationStrategy,
        input.provider,
        input.model,
        input.promptSummary,
        input.status ?? "generating",
      ],
    );
    return mapTryOn(rows[0]);
  },

  async findById(id: number): Promise<VirtualTryOnRecord | null> {
    const { rows } = await query<VirtualTryOnRecord>(
      `SELECT * FROM product_tryon_generations WHERE id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ? mapTryOn(rows[0]) : null;
  },

  async list(filters: {
    productId?: number;
    status?: TryOnGenerationStatus;
    limit?: number;
  } = {}): Promise<VirtualTryOnRecord[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    if (filters.productId) {
      conditions.push(`product_id = $${idx++}`);
      values.push(filters.productId);
    }
    if (filters.status) {
      conditions.push(`status = $${idx++}`);
      values.push(filters.status);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.min(100, Math.max(1, filters.limit ?? 30));
    values.push(limit);

    const { rows } = await query<VirtualTryOnRecord>(
      `SELECT * FROM product_tryon_generations
       ${where}
       ORDER BY created_at DESC
       LIMIT $${idx}`,
      values,
    );
    return rows.map(mapTryOn);
  },

  async update(
    id: number,
    patch: Partial<{
      productId: number | null;
      generatedMediaId: number | null;
      generatedImageUrl: string;
      generatedInspectionId: number | null;
      status: TryOnGenerationStatus;
      errorMessage: string;
      reviewedBy: string | null;
      reviewNote: string;
      reviewedAt: boolean;
    }>,
  ): Promise<VirtualTryOnRecord | null> {
    const fields = ["updated_at = NOW()"];
    const values: unknown[] = [id];
    let idx = 2;

    if (patch.productId !== undefined) {
      fields.push(`product_id = $${idx++}`);
      values.push(patch.productId);
    }
    if (patch.generatedMediaId !== undefined) {
      fields.push(`generated_media_id = $${idx++}`);
      values.push(patch.generatedMediaId);
    }
    if (patch.generatedImageUrl !== undefined) {
      fields.push(`generated_image_url = $${idx++}`);
      values.push(patch.generatedImageUrl);
    }
    if (patch.generatedInspectionId !== undefined) {
      fields.push(`generated_inspection_id = $${idx++}`);
      values.push(patch.generatedInspectionId);
    }
    if (patch.status !== undefined) {
      fields.push(`status = $${idx++}`);
      values.push(patch.status);
    }
    if (patch.errorMessage !== undefined) {
      fields.push(`error_message = $${idx++}`);
      values.push(patch.errorMessage);
    }
    if (patch.reviewedBy !== undefined) {
      fields.push(`reviewed_by = $${idx++}`);
      values.push(patch.reviewedBy);
    }
    if (patch.reviewNote !== undefined) {
      fields.push(`review_note = $${idx++}`);
      values.push(patch.reviewNote);
    }
    if (patch.reviewedAt) {
      fields.push(`reviewed_at = NOW()`);
    }

    const { rows } = await query<VirtualTryOnRecord>(
      `UPDATE product_tryon_generations SET ${fields.join(", ")} WHERE id = $1 RETURNING *`,
      values,
    );
    return rows[0] ? mapTryOn(rows[0]) : null;
  },
};
