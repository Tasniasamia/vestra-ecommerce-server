import { query } from "../config/db";

export type CouponDiscountType = "flat" | "percentage";

export interface CouponRecord {
  id: number;
  code: string;
  name: string;
  discount_type: CouponDiscountType;
  discount_value: number;
  min_order_amount: number;
  max_discount: number | null;
  usage_limit: number | null;
  used_count: number;
  starts_at: string | null;
  ends_at: string | null;
  enable: boolean;
  created_at: string;
  updated_at: string;
}

function mapCoupon(row: CouponRecord): CouponRecord {
  return {
    ...row,
    id: Number(row.id),
    discount_value: Number(row.discount_value),
    min_order_amount: Number(row.min_order_amount ?? 0),
    max_discount: row.max_discount !== null && row.max_discount !== undefined ? Number(row.max_discount) : null,
    usage_limit: row.usage_limit !== null && row.usage_limit !== undefined ? Number(row.usage_limit) : null,
    used_count: Number(row.used_count ?? 0),
    enable: Boolean(row.enable),
  };
}

export const CouponModel = {
  async ensureTable(): Promise<void> {
    await query(`
      CREATE TABLE IF NOT EXISTS coupons (
        id                BIGSERIAL PRIMARY KEY,
        code              VARCHAR(40) NOT NULL UNIQUE,
        name              VARCHAR(120) NOT NULL DEFAULT '',
        discount_type     VARCHAR(20) NOT NULL DEFAULT 'flat',
        discount_value    DOUBLE PRECISION NOT NULL DEFAULT 0,
        min_order_amount  DOUBLE PRECISION NOT NULL DEFAULT 0,
        max_discount      DOUBLE PRECISION,
        usage_limit       INT,
        used_count        INT NOT NULL DEFAULT 0,
        starts_at         TIMESTAMPTZ,
        ends_at           TIMESTAMPTZ,
        enable            BOOLEAN NOT NULL DEFAULT TRUE,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_coupons_code ON coupons (LOWER(code));
    `);
  },

  async list(onlyEnabled = false): Promise<CouponRecord[]> {
    const where = onlyEnabled ? "WHERE enable = TRUE" : "";
    const { rows } = await query<CouponRecord>(
      `SELECT * FROM coupons ${where} ORDER BY created_at DESC`,
    );
    return rows.map(mapCoupon);
  },

  async findById(id: number): Promise<CouponRecord | null> {
    const { rows } = await query<CouponRecord>("SELECT * FROM coupons WHERE id = $1 LIMIT 1", [id]);
    return rows[0] ? mapCoupon(rows[0]) : null;
  },

  async findByCode(code: string): Promise<CouponRecord | null> {
    const { rows } = await query<CouponRecord>(
      "SELECT * FROM coupons WHERE LOWER(code) = LOWER($1) LIMIT 1",
      [code.trim()],
    );
    return rows[0] ? mapCoupon(rows[0]) : null;
  },

  async create(input: {
    code: string;
    name?: string;
    discountType: CouponDiscountType;
    discountValue: number;
    minOrderAmount?: number;
    maxDiscount?: number | null;
    usageLimit?: number | null;
    startsAt?: string | null;
    endsAt?: string | null;
    enable?: boolean;
  }): Promise<CouponRecord> {
    const { rows } = await query<CouponRecord>(
      `INSERT INTO coupons (
        code, name, discount_type, discount_value, min_order_amount,
        max_discount, usage_limit, starts_at, ends_at, enable
      ) VALUES (
        UPPER($1), $2, $3, $4, $5, $6, $7, $8, $9, $10
      ) RETURNING *`,
      [
        input.code.trim(),
        input.name ?? "",
        input.discountType,
        input.discountValue,
        input.minOrderAmount ?? 0,
        input.maxDiscount ?? null,
        input.usageLimit ?? null,
        input.startsAt ?? null,
        input.endsAt ?? null,
        input.enable ?? true,
      ],
    );
    return mapCoupon(rows[0]);
  },

  async update(
    id: number,
    input: Partial<{
      code: string;
      name: string;
      discountType: CouponDiscountType;
      discountValue: number;
      minOrderAmount: number;
      maxDiscount: number | null;
      usageLimit: number | null;
      startsAt: string | null;
      endsAt: string | null;
      enable: boolean;
    }>,
  ): Promise<CouponRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [id];
    let idx = 2;
    const push = (col: string, val: unknown) => {
      fields.push(`${col} = $${idx++}`);
      values.push(val);
    };
    if (input.code !== undefined) push("code", input.code.trim().toUpperCase());
    if (input.name !== undefined) push("name", input.name);
    if (input.discountType !== undefined) push("discount_type", input.discountType);
    if (input.discountValue !== undefined) push("discount_value", input.discountValue);
    if (input.minOrderAmount !== undefined) push("min_order_amount", input.minOrderAmount);
    if (input.maxDiscount !== undefined) push("max_discount", input.maxDiscount);
    if (input.usageLimit !== undefined) push("usage_limit", input.usageLimit);
    if (input.startsAt !== undefined) push("starts_at", input.startsAt);
    if (input.endsAt !== undefined) push("ends_at", input.endsAt);
    if (input.enable !== undefined) push("enable", input.enable);
    if (!fields.length) return this.findById(id);
    fields.push("updated_at = NOW()");
    const { rows } = await query<CouponRecord>(
      `UPDATE coupons SET ${fields.join(", ")} WHERE id = $1 RETURNING *`,
      values,
    );
    return rows[0] ? mapCoupon(rows[0]) : null;
  },

  async delete(id: number): Promise<boolean> {
    const res = await query("DELETE FROM coupons WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  },

  async incrementUsed(id: number): Promise<void> {
    await query("UPDATE coupons SET used_count = used_count + 1, updated_at = NOW() WHERE id = $1", [id]);
  },

  /** Validate coupon against subtotal; returns discount amount or throws message. */
  computeDiscount(coupon: CouponRecord, subtotal: number): { discount: number; message?: string } {
    if (!coupon.enable) return { discount: 0, message: "Coupon is disabled." };
    const now = Date.now();
    if (coupon.starts_at && new Date(coupon.starts_at).getTime() > now) {
      return { discount: 0, message: "Coupon is not active yet." };
    }
    if (coupon.ends_at && new Date(coupon.ends_at).getTime() < now) {
      return { discount: 0, message: "Coupon has expired." };
    }
    if (coupon.usage_limit !== null && coupon.used_count >= coupon.usage_limit) {
      return { discount: 0, message: "Coupon usage limit reached." };
    }
    if (subtotal < coupon.min_order_amount) {
      return {
        discount: 0,
        message: `Minimum order amount is ${coupon.min_order_amount}.`,
      };
    }

    let discount = 0;
    if (coupon.discount_type === "percentage") {
      discount = (subtotal * coupon.discount_value) / 100;
      if (coupon.max_discount !== null) {
        discount = Math.min(discount, coupon.max_discount);
      }
    } else {
      discount = coupon.discount_value;
    }
    discount = Math.min(discount, subtotal);
    discount = Math.round(discount * 100) / 100;
    return { discount };
  },
};
