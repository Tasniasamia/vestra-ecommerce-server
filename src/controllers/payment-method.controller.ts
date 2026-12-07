import type { Request, Response } from "express";
import {
  PaymentMethodModel,
  toPaymentMethodResponse,
  type PaymentMethodCode,
} from "../models/payment-method.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import { numericIdSchema } from "../validators/i18n.validator";
import {
  createPaymentMethodSchema,
  updatePaymentMethodSchema,
} from "../validators/payment-settings.validator";

export const PaymentMethodController = {
  /** Public: list only enabled payment methods (credentials stripped). */
  listPublic: asyncHandler(async (_req: Request, res: Response) => {
    const rows = await PaymentMethodModel.list(true);
    return res.status(200).json({
      success: true,
      data: {
        payment_methods: rows.map((r) => toPaymentMethodResponse(r, false)),
      },
    });
  }),

  /** Admin: list all payment methods with decrypted credentials. */
  listAdmin: asyncHandler(async (_req: Request, res: Response) => {
    const rows = await PaymentMethodModel.list(false);
    return res.status(200).json({
      success: true,
      data: {
        payment_methods: rows.map((r) => toPaymentMethodResponse(r, true)),
      },
    });
  }),

  getById: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const row = await PaymentMethodModel.findById(id);
    if (!row) throw new AppError("Payment method not found.", 404);
    const isAdmin = req.user?.role === "admin";
    return res.status(200).json({
      success: true,
      data: {
        payment_method: toPaymentMethodResponse(row, isAdmin),
      },
    });
  }),

  create: asyncHandler(async (req: Request, res: Response) => {
    const body = createPaymentMethodSchema.parse(req.body);
    const existing = await PaymentMethodModel.findByCode(body.code);
    if (existing) {
      throw new AppError(`Payment method with code '${body.code}' already exists.`, 409);
    }

    const row = await PaymentMethodModel.create({
      name: body.name,
      code: body.code as PaymentMethodCode,
      logoUrl: body.logo_url,
      logoId: body.logo_id,
      enable: body.enable,
      credentials: body.credentials,
    });

    return res.status(201).json({
      success: true,
      message: "Payment method created successfully.",
      data: {
        payment_method: toPaymentMethodResponse(row, true),
      },
    });
  }),

  update: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const body = updatePaymentMethodSchema.parse(req.body);

    const existing = await PaymentMethodModel.findById(id);
    if (!existing) throw new AppError("Payment method not found.", 404);

    if (body.code && body.code.toLowerCase() !== existing.code.toLowerCase()) {
      const clash = await PaymentMethodModel.findByCode(body.code);
      if (clash) {
        throw new AppError(`Payment method with code '${body.code}' already exists.`, 409);
      }
    }

    const updated = await PaymentMethodModel.update(id, {
      name: body.name,
      code: body.code as PaymentMethodCode | undefined,
      logoUrl: body.logo_url,
      logoId: body.logo_id,
      enable: body.enable,
      credentials: body.credentials,
    });

    return res.status(200).json({
      success: true,
      message: "Payment method updated successfully.",
      data: {
        payment_method: toPaymentMethodResponse(updated!, true),
      },
    });
  }),

  delete: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const deleted = await PaymentMethodModel.delete(id);
    if (!deleted) throw new AppError("Payment method not found.", 404);

    return res.status(200).json({
      success: true,
      message: "Payment method deleted successfully.",
    });
  }),
};
