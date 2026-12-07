import { query } from "../config/db";

export interface ProductCommentRecord {
  id: number;
  product_id: number;
  user_id: string;
  content: string;
  created_at: string;
  updated_at: string;
  author: {
    id: string;
    full_name: string;
    avatar_url: string | null;
    role: string;
  };
}

interface RawCommentRow {
  id: number | string;
  product_id: number | string;
  user_id: string;
  content: string;
  created_at: string;
  updated_at: string;
  author_name: string;
  author_avatar: string | null;
  author_role: string;
}

function mapComment(r: RawCommentRow): ProductCommentRecord {
  return {
    id: Number(r.id),
    product_id: Number(r.product_id),
    user_id: r.user_id,
    content: r.content,
    created_at: r.created_at,
    updated_at: r.updated_at,
    author: {
      id: r.user_id,
      full_name: r.author_name,
      avatar_url: r.author_avatar,
      role: r.author_role,
    },
  };
}

export const ProductCommentModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS product_comments (
        id         BIGSERIAL PRIMARY KEY,
        product_id BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        content    TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_product_comments_product ON product_comments (product_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_product_comments_user ON product_comments (user_id);
    `);
  },

  async listByProduct(
    productId: number,
    page: number,
    limit: number,
  ): Promise<{ items: ProductCommentRecord[]; total: number }> {
    const offset = (page - 1) * limit;
    const countRes = await query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM product_comments WHERE product_id = $1",
      [productId],
    );
    const total = Number(countRes.rows[0]?.count ?? 0);

    const { rows } = await query<RawCommentRow>(
      `SELECT
         pc.*,
         u.full_name AS author_name,
         u.avatar_url AS author_avatar,
         u.role AS author_role
       FROM product_comments pc
       INNER JOIN users u ON u.id = pc.user_id
       WHERE pc.product_id = $1
       ORDER BY pc.created_at DESC
       LIMIT $2 OFFSET $3`,
      [productId, limit, offset],
    );

    return { items: rows.map(mapComment), total };
  },

  async findById(id: number): Promise<ProductCommentRecord | null> {
    const { rows } = await query<RawCommentRow>(
      `SELECT
         pc.*,
         u.full_name AS author_name,
         u.avatar_url AS author_avatar,
         u.role AS author_role
       FROM product_comments pc
       INNER JOIN users u ON u.id = pc.user_id
       WHERE pc.id = $1
       LIMIT 1`,
      [id],
    );
    return rows[0] ? mapComment(rows[0]) : null;
  },

  async create(productId: number, userId: string, content: string): Promise<ProductCommentRecord> {
    const { rows } = await query<{ id: number | string }>(
      `INSERT INTO product_comments (product_id, user_id, content)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [productId, userId, content],
    );
    const created = await this.findById(Number(rows[0].id));
    return created!;
  },

  async update(id: number, content: string): Promise<ProductCommentRecord | null> {
    const res = await query(
      "UPDATE product_comments SET content = $2, updated_at = NOW() WHERE id = $1",
      [id, content],
    );
    if ((res.rowCount ?? 0) === 0) return null;
    return this.findById(id);
  },

  async delete(id: number): Promise<boolean> {
    const res = await query("DELETE FROM product_comments WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },
};
