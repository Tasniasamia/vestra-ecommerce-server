import { query } from "../config/db";

export const ProductLikeModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS product_likes (
        id         BIGSERIAL PRIMARY KEY,
        product_id BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_product_likes_product_user UNIQUE (product_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_product_likes_product ON product_likes (product_id);
      CREATE INDEX IF NOT EXISTS idx_product_likes_user ON product_likes (user_id);
    `);
  },

  async like(productId: number, userId: string): Promise<void> {
    await query(
      `INSERT INTO product_likes (product_id, user_id)
       VALUES ($1, $2)
       ON CONFLICT (product_id, user_id) DO NOTHING`,
      [productId, userId],
    );
  },

  async unlike(productId: number, userId: string): Promise<void> {
    await query("DELETE FROM product_likes WHERE product_id = $1 AND user_id = $2", [
      productId,
      userId,
    ]);
  },

  async getStatus(productId: number, userId?: string): Promise<{ likesCount: number; isLiked: boolean }> {
    const countRes = await query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM product_likes WHERE product_id = $1",
      [productId],
    );
    const likesCount = Number(countRes.rows[0]?.count ?? 0);

    if (!userId) return { likesCount, isLiked: false };

    const likedRes = await query<{ exists: boolean }>(
      "SELECT EXISTS(SELECT 1 FROM product_likes WHERE product_id = $1 AND user_id = $2) AS exists",
      [productId, userId],
    );
    return { likesCount, isLiked: Boolean(likedRes.rows[0]?.exists) };
  },
};
