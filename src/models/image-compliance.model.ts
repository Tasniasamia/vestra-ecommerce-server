import { query } from "../config/db";

export type InspectionStatus =
  | "pending"
  | "analyzing"
  | "approved"
  | "rejected"
  | "manual_review"
  | "correction_in_progress"
  | "corrected_awaiting_approval";

export type RuleSeverity = "high" | "medium" | "low";

export interface FailedRuleItem {
  rule: string;
  reason: string;
  severity: RuleSeverity;
}

export interface InspectionChecks {
  isCorrectProduct: boolean | null;
  isSingleProduct: boolean | null;
  detectedProductCount: number | null;
  productFullyVisible: boolean | null;
  angleAcceptable: boolean | null;
  detectedAngle: string | null;
  hasHumanModel: boolean | null;
  backgroundSuitable: boolean | null;
  hasUnrelatedObjects: boolean | null;
  unrelatedObjects: string[];
  aspectRatioValid: boolean | null;
  resolutionValid: boolean | null;
  width?: number | null;
  height?: number | null;
}

export interface ReinspectionSummary {
  status: "approved" | "rejected" | "manual_review";
  detectedProductType: string;
  confidence: number;
  provider: string;
  model: string;
  checks: InspectionChecks;
  failedRules: FailedRuleItem[];
  suggestions: string[];
  message: string;
}

export interface ImageCorrectionRecord {
  id: number;
  inspection_id: number;
  attempt_number: number;
  source_media_id: number | null;
  source_image_url: string;
  corrected_media_id: number | null;
  corrected_image_url: string;
  instruction_prompt: string;
  provider: string;
  model: string;
  status: "processing" | "completed" | "failed";
  error_message: string;
  reinspection_result: ReinspectionSummary | null;
  created_at: string;
}

export interface ImageInspectionRecord {
  id: number;
  product_id: number | null;
  image_role: "thumbnail" | "gallery";
  product_type: string;
  original_media_id: number | null;
  original_image_url: string;
  active_media_id: number | null;
  active_image_url: string;
  standard_id: number | null;
  standard_version: number | null;
  standard_name?: string | null;
  status: InspectionStatus;
  provider: string;
  model: string;
  detected_product_type: string;
  confidence: number;
  checks: InspectionChecks;
  failed_rules: FailedRuleItem[];
  suggestions: string[];
  message: string;
  reviewed_by: string | null;
  review_decision: "approved" | "rejected" | "overridden" | null;
  review_note: string;
  reviewed_at: string | null;
  corrections: ImageCorrectionRecord[];
  created_at: string;
  updated_at: string;
}

function mapCorrection(row: ImageCorrectionRecord): ImageCorrectionRecord {
  return {
    ...row,
    id: Number(row.id),
    inspection_id: Number(row.inspection_id),
    attempt_number: Number(row.attempt_number),
    source_media_id: row.source_media_id !== null ? Number(row.source_media_id) : null,
    corrected_media_id: row.corrected_media_id !== null ? Number(row.corrected_media_id) : null,
    reinspection_result: row.reinspection_result ?? null,
  };
}

function mapInspection(
  row: Omit<ImageInspectionRecord, "corrections">,
  corrections: ImageCorrectionRecord[] = [],
): ImageInspectionRecord {
  return {
    ...row,
    id: Number(row.id),
    product_id: row.product_id !== null ? Number(row.product_id) : null,
    original_media_id: row.original_media_id !== null ? Number(row.original_media_id) : null,
    active_media_id: row.active_media_id !== null ? Number(row.active_media_id) : null,
    standard_id: row.standard_id !== null ? Number(row.standard_id) : null,
    standard_version: row.standard_version !== null ? Number(row.standard_version) : null,
    confidence: Number(row.confidence ?? 0),
    failed_rules: Array.isArray(row.failed_rules) ? row.failed_rules : [],
    suggestions: Array.isArray(row.suggestions) ? row.suggestions : [],
    corrections,
  };
}

export const ImageComplianceModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS product_image_inspections (
        id                    BIGSERIAL PRIMARY KEY,
        product_id            BIGINT REFERENCES products(id) ON DELETE SET NULL,
        image_role            VARCHAR(24) NOT NULL DEFAULT 'thumbnail',
        product_type          VARCHAR(80) NOT NULL DEFAULT '',
        original_media_id     BIGINT REFERENCES media(id) ON DELETE SET NULL,
        original_image_url    TEXT NOT NULL,
        active_media_id       BIGINT REFERENCES media(id) ON DELETE SET NULL,
        active_image_url      TEXT NOT NULL,
        standard_id           BIGINT REFERENCES image_standards(id) ON DELETE SET NULL,
        standard_version      INT,
        status                VARCHAR(40) NOT NULL DEFAULT 'pending',
        provider              VARCHAR(40) NOT NULL DEFAULT 'none',
        model                 VARCHAR(120) NOT NULL DEFAULT '',
        detected_product_type VARCHAR(120) NOT NULL DEFAULT 'unknown',
        confidence            DOUBLE PRECISION NOT NULL DEFAULT 0,
        checks                JSONB NOT NULL DEFAULT '{}'::jsonb,
        failed_rules          JSONB NOT NULL DEFAULT '[]'::jsonb,
        suggestions           JSONB NOT NULL DEFAULT '[]'::jsonb,
        message               TEXT NOT NULL DEFAULT '',
        reviewed_by           UUID REFERENCES users(id) ON DELETE SET NULL,
        review_decision       VARCHAR(24),
        review_note           TEXT NOT NULL DEFAULT '',
        reviewed_at           TIMESTAMPTZ,
        created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS product_image_corrections (
        id                  BIGSERIAL PRIMARY KEY,
        inspection_id       BIGINT NOT NULL REFERENCES product_image_inspections(id) ON DELETE CASCADE,
        attempt_number      INT NOT NULL DEFAULT 1,
        source_media_id     BIGINT REFERENCES media(id) ON DELETE SET NULL,
        source_image_url    TEXT NOT NULL,
        corrected_media_id  BIGINT REFERENCES media(id) ON DELETE SET NULL,
        corrected_image_url TEXT NOT NULL DEFAULT '',
        instruction_prompt  TEXT NOT NULL DEFAULT '',
        provider            VARCHAR(40) NOT NULL DEFAULT 'none',
        model               VARCHAR(120) NOT NULL DEFAULT '',
        status              VARCHAR(24) NOT NULL DEFAULT 'processing',
        error_message       TEXT NOT NULL DEFAULT '',
        reinspection_result JSONB,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_inspections_product ON product_image_inspections (product_id);
      CREATE INDEX IF NOT EXISTS idx_inspections_status ON product_image_inspections (status);
      CREATE INDEX IF NOT EXISTS idx_corrections_inspection ON product_image_corrections (inspection_id);
    `);
  },

  async createInspection(input: {
    productId?: number | null;
    imageRole?: "thumbnail" | "gallery";
    productType: string;
    originalMediaId?: number | null;
    originalImageUrl: string;
    standardId?: number | null;
    standardVersion?: number | null;
    status: InspectionStatus;
    provider: string;
    model: string;
    detectedProductType: string;
    confidence: number;
    checks: InspectionChecks;
    failedRules: FailedRuleItem[];
    suggestions: string[];
    message: string;
  }): Promise<ImageInspectionRecord> {
    const { rows } = await query<{ id: number }>(
      `INSERT INTO product_image_inspections (
        product_id, image_role, product_type,
        original_media_id, original_image_url,
        active_media_id, active_image_url,
        standard_id, standard_version,
        status, provider, model, detected_product_type, confidence,
        checks, failed_rules, suggestions, message
      )
      VALUES (
        $1, $2, $3,
        $4, $5,
        $4, $5,
        $6, $7,
        $8, $9, $10, $11, $12,
        $13::jsonb, $14::jsonb, $15::jsonb, $16
      )
      RETURNING id`,
      [
        input.productId ?? null,
        input.imageRole ?? "thumbnail",
        input.productType,
        input.originalMediaId ?? null,
        input.originalImageUrl,
        input.standardId ?? null,
        input.standardVersion ?? null,
        input.status,
        input.provider,
        input.model,
        input.detectedProductType,
        input.confidence,
        JSON.stringify(input.checks),
        JSON.stringify(input.failedRules),
        JSON.stringify(input.suggestions),
        input.message,
      ],
    );
    const created = await this.findInspectionById(Number(rows[0].id));
    return created!;
  },

  async findInspectionById(id: number): Promise<ImageInspectionRecord | null> {
    const { rows } = await query<Omit<ImageInspectionRecord, "corrections">>(
      `SELECT i.*, s.name AS standard_name
       FROM product_image_inspections i
       LEFT JOIN image_standards s ON s.id = i.standard_id
       WHERE i.id = $1
       LIMIT 1`,
      [id],
    );
    if (!rows[0]) return null;

    const { rows: corrRows } = await query<ImageCorrectionRecord>(
      `SELECT * FROM product_image_corrections
       WHERE inspection_id = $1
       ORDER BY attempt_number DESC, id DESC`,
      [id],
    );
    return mapInspection(rows[0], corrRows.map(mapCorrection));
  },

  async listInspections(filters: {
    productId?: number;
    status?: InspectionStatus;
    limit?: number;
  } = {}): Promise<ImageInspectionRecord[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    if (filters.productId) {
      conditions.push(`i.product_id = $${idx++}`);
      values.push(filters.productId);
    }
    if (filters.status) {
      conditions.push(`i.status = $${idx++}`);
      values.push(filters.status);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.min(100, Math.max(1, filters.limit ?? 30));
    values.push(limit);

    const { rows } = await query<Omit<ImageInspectionRecord, "corrections">>(
      `SELECT i.*, s.name AS standard_name
       FROM product_image_inspections i
       LEFT JOIN image_standards s ON s.id = i.standard_id
       ${where}
       ORDER BY i.created_at DESC
       LIMIT $${idx}`,
      values,
    );

    if (rows.length === 0) return [];
    const ids = rows.map((r) => Number(r.id));
    const { rows: corrRows } = await query<ImageCorrectionRecord>(
      `SELECT * FROM product_image_corrections
       WHERE inspection_id = ANY($1::bigint[])
       ORDER BY attempt_number DESC, id DESC`,
      [ids],
    );

    const byInspection = new Map<number, ImageCorrectionRecord[]>();
    for (const c of corrRows.map(mapCorrection)) {
      const list = byInspection.get(c.inspection_id) ?? [];
      list.push(c);
      byInspection.set(c.inspection_id, list);
    }

    return rows.map((r) => mapInspection(r, byInspection.get(Number(r.id)) ?? []));
  },

  async updateInspectionStatus(
    id: number,
    status: InspectionStatus,
    extra?: {
      activeMediaId?: number | null;
      activeImageUrl?: string;
      reviewedBy?: string | null;
      reviewDecision?: "approved" | "rejected" | "overridden" | null;
      reviewNote?: string;
    },
  ): Promise<ImageInspectionRecord | null> {
    const fields = ["status = $2", "updated_at = NOW()"];
    const values: unknown[] = [id, status];
    let idx = 3;

    if (extra?.activeMediaId !== undefined) {
      fields.push(`active_media_id = $${idx++}`);
      values.push(extra.activeMediaId);
    }
    if (extra?.activeImageUrl !== undefined) {
      fields.push(`active_image_url = $${idx++}`);
      values.push(extra.activeImageUrl);
    }
    if (extra?.reviewedBy !== undefined) {
      fields.push(`reviewed_by = $${idx++}`);
      values.push(extra.reviewedBy);
    }
    if (extra?.reviewDecision !== undefined) {
      fields.push(`review_decision = $${idx++}`, "reviewed_at = NOW()");
      values.push(extra.reviewDecision);
    }
    if (extra?.reviewNote !== undefined) {
      fields.push(`review_note = $${idx++}`);
      values.push(extra.reviewNote);
    }

    await query(`UPDATE product_image_inspections SET ${fields.join(", ")} WHERE id = $1`, values);
    return this.findInspectionById(id);
  },

  async createCorrectionAttempt(input: {
    inspectionId: number;
    sourceMediaId?: number | null;
    sourceImageUrl: string;
    instructionPrompt: string;
    provider: string;
    model: string;
  }): Promise<ImageCorrectionRecord> {
    const countRes = await query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM product_image_corrections WHERE inspection_id = $1`,
      [input.inspectionId],
    );
    const attemptNumber = (countRes.rows[0]?.cnt ?? 0) + 1;

    const { rows } = await query<ImageCorrectionRecord>(
      `INSERT INTO product_image_corrections (
        inspection_id, attempt_number, source_media_id, source_image_url,
        instruction_prompt, provider, model, status
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'processing')
      RETURNING *`,
      [
        input.inspectionId,
        attemptNumber,
        input.sourceMediaId ?? null,
        input.sourceImageUrl,
        input.instructionPrompt,
        input.provider,
        input.model,
      ],
    );
    return mapCorrection(rows[0]);
  },

  async completeCorrectionAttempt(
    correctionId: number,
    input: {
      status: "completed" | "failed";
      correctedMediaId?: number | null;
      correctedImageUrl?: string;
      errorMessage?: string;
      reinspectionResult?: ReinspectionSummary | null;
    },
  ): Promise<ImageCorrectionRecord | null> {
    const { rows } = await query<ImageCorrectionRecord>(
      `UPDATE product_image_corrections
       SET status = $2,
           corrected_media_id = $3,
           corrected_image_url = $4,
           error_message = $5,
           reinspection_result = $6::jsonb
       WHERE id = $1
       RETURNING *`,
      [
        correctionId,
        input.status,
        input.correctedMediaId ?? null,
        input.correctedImageUrl ?? "",
        input.errorMessage ?? "",
        input.reinspectionResult ? JSON.stringify(input.reinspectionResult) : null,
      ],
    );
    return rows[0] ? mapCorrection(rows[0]) : null;
  },
};
