import { query } from "../config/db";
import type { LocalizedString } from "./translation.model";

export interface CartItemRecord {
  id: number;
  cart_id: number;
  product_id: number;
  variant_id: string;
  size: string;
  color: string;
  quantity: number;
  unit_price: number;
  product_slug?: string;
  product_name?: LocalizedString;
  product_thumbnail?: string;
  product_status?: string;
  stock_quantity?: number;
  created_at: string;
  updated_at: string;
}

export interface CartRecord {
  id: number;
  user_id: string;
  created_at: string;
  updated_at: string;
  items: CartItemRecord[];
  subtotal: number;
  item_count: number;
}

function mapItem(row: CartItemRecord): CartItemRecord {
  return {
    ...row,
    id: Number(row.id),
    cart_id: Number(row.cart_id),
    product_id: Number(row.product_id),
    quantity: Number(row.quantity),
    unit_price: Number(row.unit_price),
    stock_quantity:
      row.stock_quantity !== undefined && row.stock_quantity !== null
        ? Number(row.stock_quantity)
        : undefined,
    product_name: row.product_name ?? {},
  };
}

export const CartModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS carts (
        id         BIGSERIAL PRIMARY KEY,
        user_id    UUID NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS cart_items (
        id          BIGSERIAL PRIMARY KEY,
        cart_id     BIGINT NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
        product_id  BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        variant_id  VARCHAR(80) NOT NULL DEFAULT '',
        size        VARCHAR(40) NOT NULL DEFAULT '',
        color       VARCHAR(40) NOT NULL DEFAULT '',
        quantity    INT NOT NULL DEFAULT 1 CHECK (quantity > 0),
        unit_price  DOUBLE PRECISION NOT NULL DEFAULT 0,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (cart_id, product_id, variant_id, size, color)
      );
      CREATE INDEX IF NOT EXISTS idx_cart_items_cart ON cart_items(cart_id);
      CREATE INDEX IF NOT EXISTS idx_carts_user ON carts(user_id);
    `);
  },

  async getOrCreateCartId(userId: string): Promise<number> {
    const existing = await query<{ id: number }>(
      "SELECT id FROM carts WHERE user_id = $1 LIMIT 1",
      [userId],
    );
    if (existing.rows[0]) return Number(existing.rows[0].id);

    const created = await query<{ id: number }>(
      `INSERT INTO carts (user_id) VALUES ($1) RETURNING id`,
      [userId],
    );
    return Number(created.rows[0].id);
  },

  async getCart(userId: string): Promise<CartRecord> {
    const cartId = await this.getOrCreateCartId(userId);
    const { rows } = await query<CartItemRecord>(
      `SELECT
         ci.*,
         p.slug AS product_slug,
         p.name AS product_name,
         p.thumbnail_url AS product_thumbnail,
         p.status AS product_status,
         p.stock_quantity AS stock_quantity
       FROM cart_items ci
       JOIN products p ON p.id = ci.product_id
       WHERE ci.cart_id = $1
       ORDER BY ci.created_at DESC`,
      [cartId],
    );

    const items = rows.map(mapItem);
    const subtotal = items.reduce((sum, i) => sum + i.unit_price * i.quantity, 0);
    const item_count = items.reduce((sum, i) => sum + i.quantity, 0);

    const meta = await query<{ created_at: string; updated_at: string }>(
      "SELECT created_at, updated_at FROM carts WHERE id = $1",
      [cartId],
    );

    return {
      id: cartId,
      user_id: userId,
      created_at: meta.rows[0]?.created_at ?? new Date().toISOString(),
      updated_at: meta.rows[0]?.updated_at ?? new Date().toISOString(),
      items,
      subtotal,
      item_count,
    };
  },

  async addItem(
    userId: string,
    input: {
      productId: number;
      quantity: number;
      variantId?: string;
      size?: string;
      color?: string;
      unitPrice: number;
    },
  ): Promise<CartRecord> {
    const cartId = await this.getOrCreateCartId(userId);
    const variantId = input.variantId ?? "";
    const size = input.size ?? "";
    const color = input.color ?? "";

    await query(
      `INSERT INTO cart_items (cart_id, product_id, variant_id, size, color, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (cart_id, product_id, variant_id, size, color)
       DO UPDATE SET
         quantity = cart_items.quantity + EXCLUDED.quantity,
         unit_price = EXCLUDED.unit_price,
         updated_at = NOW()`,
      [cartId, input.productId, variantId, size, color, input.quantity, input.unitPrice],
    );

    await query("UPDATE carts SET updated_at = NOW() WHERE id = $1", [cartId]);
    return this.getCart(userId);
  },

  async updateItem(
    userId: string,
    itemId: number,
    quantity: number,
  ): Promise<CartRecord> {
    const cartId = await this.getOrCreateCartId(userId);
    if (quantity <= 0) {
      await query("DELETE FROM cart_items WHERE id = $1 AND cart_id = $2", [itemId, cartId]);
    } else {
      const res = await query(
        `UPDATE cart_items SET quantity = $1, updated_at = NOW()
         WHERE id = $2 AND cart_id = $3`,
        [quantity, itemId, cartId],
      );
      if ((res.rowCount ?? 0) === 0) {
        throw new Error("CART_ITEM_NOT_FOUND");
      }
    }
    await query("UPDATE carts SET updated_at = NOW() WHERE id = $1", [cartId]);
    return this.getCart(userId);
  },

  async removeItem(userId: string, itemId: number): Promise<CartRecord> {
    const cartId = await this.getOrCreateCartId(userId);
    await query("DELETE FROM cart_items WHERE id = $1 AND cart_id = $2", [itemId, cartId]);
    await query("UPDATE carts SET updated_at = NOW() WHERE id = $1", [cartId]);
    return this.getCart(userId);
  },

  async clear(userId: string): Promise<CartRecord> {
    const cartId = await this.getOrCreateCartId(userId);
    await query("DELETE FROM cart_items WHERE cart_id = $1", [cartId]);
    await query("UPDATE carts SET updated_at = NOW() WHERE id = $1", [cartId]);
    return this.getCart(userId);
  },
};
