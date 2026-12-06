import { query } from "../config/db";

export type MediaType = "image" | "video" | "pdf" | "file";

export interface MediaRecord {
  id: number;
  image_id: string;
  public_url: string;
  secure_url: string;
  resource_type: string;
  format: string;
  type: MediaType;
  model_name: string;
  model_id: string | null;
  folder: string;
  size: number;
  width: number;
  height: number;
  original_name: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface MediaResponse {
  id: number;
  image_id: string;
  public_url: string;
  secure_url: string;
  resource_type: string;
  format: string;
  type: MediaType;
  model_name: string;
  model_id: string | null;
  folder: string;
  size: number;
  width: number;
  height: number;
  original_name: string;
  created_at: string;
}

export function toMediaResponse(m: MediaRecord): MediaResponse {
  return {
    id: Number(m.id),
    image_id: m.image_id,
    public_url: m.public_url,
    secure_url: m.secure_url,
    resource_type: m.resource_type,
    format: m.format,
    type: m.type,
    model_name: m.model_name,
    model_id: m.model_id,
    folder: m.folder,
    size: Number(m.size),
    width: Number(m.width),
    height: Number(m.height),
    original_name: m.original_name,
    created_at: m.created_at,
  };
}

export function toModelKeyedResponse(m: MediaRecord): Record<string, unknown> {
  return {
    [`${m.model_name}_url`]: m.secure_url,
    [`${m.model_name}_id`]: Number(m.id),
    image_id: m.image_id,
    public_url: m.public_url,
    type: m.type,
    model_name: m.model_name,
    created_at: m.created_at,
  };
}

export const MediaModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS media (
        id            BIGSERIAL PRIMARY KEY,
        image_id      VARCHAR(512) NOT NULL,
        public_url    TEXT NOT NULL,
        secure_url    TEXT NOT NULL,
        resource_type VARCHAR(32) NOT NULL DEFAULT 'image',
        format        VARCHAR(32) NOT NULL DEFAULT '',
        type          VARCHAR(32) NOT NULL DEFAULT 'image',
        model_name    VARCHAR(64) NOT NULL,
        model_id      VARCHAR(64),
        folder        VARCHAR(255) NOT NULL DEFAULT '',
        size          BIGINT NOT NULL DEFAULT 0,
        width         INT NOT NULL DEFAULT 0,
        height        INT NOT NULL DEFAULT 0,
        original_name VARCHAR(512) NOT NULL DEFAULT '',
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        deleted_at    TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_media_image_id ON media (image_id);
      CREATE INDEX IF NOT EXISTS idx_media_model ON media (model_name, model_id);
      CREATE INDEX IF NOT EXISTS idx_media_type ON media (type);
    `);
  },

  async create(input: {
    imageId: string;
    publicUrl: string;
    secureUrl: string;
    resourceType: string;
    format: string;
    type: MediaType;
    modelName: string;
    modelId?: string | null;
    folder: string;
    size: number;
    width: number;
    height: number;
    originalName: string;
  }): Promise<MediaRecord> {
    const { rows } = await query<MediaRecord>(
      `INSERT INTO media (
        image_id, public_url, secure_url, resource_type, format, type,
        model_name, model_id, folder, size, width, height, original_name
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING *`,
      [
        input.imageId,
        input.publicUrl,
        input.secureUrl,
        input.resourceType,
        input.format,
        input.type,
        input.modelName,
        input.modelId ?? null,
        input.folder,
        input.size,
        input.width,
        input.height,
        input.originalName,
      ],
    );
    return rows[0];
  },

  async findById(id: number): Promise<MediaRecord | null> {
    const { rows } = await query<MediaRecord>(
      "SELECT * FROM media WHERE id = $1 AND deleted_at IS NULL LIMIT 1",
      [id],
    );
    return rows[0] ?? null;
  },

  async list(filters: {
    modelName?: string;
    modelId?: string;
    type?: MediaType;
    page: number;
    limit: number;
  }): Promise<{ items: MediaRecord[]; total: number }> {
    const conditions: string[] = ["deleted_at IS NULL"];
    const values: unknown[] = [];
    let idx = 1;

    if (filters.modelName) {
      conditions.push(`model_name = $${idx++}`);
      values.push(filters.modelName);
    }
    if (filters.modelId) {
      conditions.push(`model_id = $${idx++}`);
      values.push(filters.modelId);
    }
    if (filters.type) {
      conditions.push(`type = $${idx++}`);
      values.push(filters.type);
    }

    const where = `WHERE ${conditions.join(" AND ")}`;
    const offset = (filters.page - 1) * filters.limit;

    const countResult = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM media ${where}`,
      values,
    );
    const total = Number(countResult.rows[0]?.count ?? 0);

    const { rows } = await query<MediaRecord>(
      `SELECT * FROM media ${where}
       ORDER BY created_at DESC
       LIMIT $${idx++} OFFSET $${idx++}`,
      [...values, filters.limit, offset],
    );

    return { items: rows, total };
  },

  async hardDelete(id: number): Promise<boolean> {
    const result = await query("DELETE FROM media WHERE id = $1", [id]);
    return (result.rowCount ?? 0) > 0;
  },
};
