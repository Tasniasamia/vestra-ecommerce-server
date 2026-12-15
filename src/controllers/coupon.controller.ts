import type { Request, Response } from "express";
import { z } from "zod";
import { CouponModel } from "../models/coupon.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";

const couponBodySchema = z.object({
  code: z.string().trim().min(2).max(40),
  name: z.string().trim().max(120).optional().default(""),
  discount_type: z.enum(["flat", "percentage"]),
  discount_value: z.coerce.number().positive(),
  min_order_amount: z.coerce.number().min(0).optional().default(0),
  max_discount: z.coerce.number().min(0).nullable().optional().default(null),
  usage_limit: z.coerce.number().int().positive().nullable().optional().default(null),
  starts_at: z.string().nullable().optional().default(null),
  ends_at: z.string().nullable().optional().default(null),
  enable: z.boolean().optional().default(true),
});

export const CouponController = {
  listAdmin: asyncHandler(async (_req: Request, res: Response) => {
    const coupons = await CouponModel.list(false);
    return res.status(200).json({ success: true, data: { coupons } });
  }),

  create: asyncHandler(async (req: Request, res: Response) => {
    const body = couponBodySchema.parse(req.body);
    const existing = await CouponModel.findByCode(body.code);
    if (existing) throw new AppError("Coupon code already exists.", 409);
    if (body.discount_type === "percentage" && body.discount_value > 100) {
      throw new AppError("Percentage discount cannot exceed 100.", 400);
    }
    const coupon = await CouponModel.create({
      code: body.code,
      name: body.name,
      discountType: body.discount_type,
      discountValue: body.discount_value,
      minOrderAmount: body.min_order_amount,
      maxDiscount: body.max_discount,
      usageLimit: body.usage_limit,
      startsAt: body.starts_at,
      endsAt: body.ends_at,
      enable: body.enable,
    });
    return res.status(201).json({ success: true, message: "Coupon created.", data: { coupon } });
  }),

  update: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) throw new AppError("Invalid coupon id.", 400);
    const body = couponBodySchema.partial().parse(req.body);
    if (body.code) {
      const existing = await CouponModel.findByCode(body.code);
      if (existing && existing.id !== id) throw new AppError("Coupon code already exists.", 409);
    }
    if (body.discount_type === "percentage" && body.discount_value && body.discount_value > 100) {
      throw new AppError("Percentage discount cannot exceed 100.", 400);
    }
    const coupon = await CouponModel.update(id, {
      code: body.code,
      name: body.name,
      discountType: body.discount_type,
      discountValue: body.discount_value,
      minOrderAmount: body.min_order_amount,
      maxDiscount: body.max_discount,
      usageLimit: body.usage_limit,
      startsAt: body.starts_at,
      endsAt: body.ends_at,
      enable: body.enable,
    });
    if (!coupon) throw new AppError("Coupon not found.", 404);
    return res.status(200).json({ success: true, message: "Coupon updated.", data: { coupon } });
  }),

  remove: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) throw new AppError("Invalid coupon id.", 400);
    const ok = await CouponModel.delete(id);
    if (!ok) throw new AppError("Coupon not found.", 404);
    return res.status(200).json({ success: true, message: "Coupon deleted." });
  }),

  /** Public: validate code against a subtotal */
  validate: asyncHandler(async (req: Request, res: Response) => {
    const schema = z.object({
      code: z.string().trim().min(1),
      subtotal: z.coerce.number().min(0),
    });
    const body = schema.parse(req.body);
    const coupon = await CouponModel.findByCode(body.code);
    if (!coupon) throw new AppError("Invalid coupon code.", 404);
    const result = CouponModel.computeDiscount(coupon, body.subtotal);
    if (result.message && result.discount <= 0) {
      throw new AppError(result.message, 400);
    }
    return res.status(200).json({
      success: true,
      data: {
        coupon: {
          id: coupon.id,
          code: coupon.code,
          name: coupon.name,
          discount_type: coupon.discount_type,
          discount_value: coupon.discount_value,
        },
        discount: result.discount,
        subtotal: body.subtotal,
        total: Math.max(0, body.subtotal - result.discount),
      },
    });
  }),
};
