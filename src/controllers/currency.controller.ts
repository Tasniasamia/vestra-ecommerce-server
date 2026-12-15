import type { Request, Response } from "express";
import { CurrencyModel, type CurrencyStatus } from "../models/currency.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  convertCurrencySchema,
  createCurrencySchema,
  numericIdSchema,
  setDefaultIdSchema,
  updateCurrencySchema,
} from "../validators/i18n.validator";

export const CurrencyController = {
  list: asyncHandler(async (req: Request, res: Response) => {
    const status =
      req.query.status === "enable" || req.query.status === "disable"
        ? (req.query.status as CurrencyStatus)
        : undefined;
    const currencies = await CurrencyModel.list(status);
    return res.status(200).json({
      success: true,
      data: { currencies },
    });
  }),

  getDefault: asyncHandler(async (_req: Request, res: Response) => {
    const currency = await CurrencyModel.findDefault();
    if (!currency) throw new AppError("No default currency configured.", 404);
    return res.status(200).json({
      success: true,
      data: { currency },
    });
  }),

  getByCode: asyncHandler(async (req: Request, res: Response) => {
    const code = String(req.params.code ?? "").trim();
    const currency = await CurrencyModel.findByCode(code);
    if (!currency) throw new AppError("Currency not found.", 404);
    return res.status(200).json({
      success: true,
      data: { currency },
    });
  }),

  convert: asyncHandler(async (req: Request, res: Response) => {
    const { amount, from, to } = convertCurrencySchema.parse(req.body);
    const source = await CurrencyModel.findByCode(from);
    const target = await CurrencyModel.findByCode(to);
    if (!source) throw new AppError(`Source currency '${from}' not found.`, 404);
    if (!target) throw new AppError(`Target currency '${to}' not found.`, 404);

    // Base currency is BDT: amountInBDT = amount * source.rate_to_bdt
    const amountInBdt = amount * source.rate_to_bdt;
    const converted = Number((amountInBdt / target.rate_to_bdt).toFixed(2));

    return res.status(200).json({
      success: true,
      data: {
        from: source.code,
        to: target.code,
        symbol: target.symbol,
        original: amount,
        converted,
      },
    });
  }),

  create: asyncHandler(async (req: Request, res: Response) => {
    const body = createCurrencySchema.parse(req.body);
    const existing = await CurrencyModel.findByCode(body.code);
    if (existing) {
      throw new AppError(`Currency '${body.code}' already exists.`, 409);
    }

    const currency = await CurrencyModel.create({
      code: body.code,
      name: body.name,
      symbol: body.symbol,
      rateToBdt: body.rate_to_bdt,
      isDefault: body.is_default,
      status: body.status,
    });

    return res.status(201).json({
      success: true,
      message: "Currency created successfully.",
      data: { currency },
    });
  }),

  update: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const body = updateCurrencySchema.parse(req.body);
    const existing = await CurrencyModel.findById(id);
    if (!existing) throw new AppError("Currency not found.", 404);

    if (existing.is_default && body.status === "disable") {
      throw new AppError("Cannot disable the default currency.", 400);
    }

    const currency = await CurrencyModel.update(id, {
      code: body.code,
      name: body.name,
      symbol: body.symbol,
      rateToBdt: body.rate_to_bdt,
      isDefault: body.is_default,
      status: body.status,
    });

    return res.status(200).json({
      success: true,
      message: "Currency updated successfully.",
      data: { currency },
    });
  }),

  setDefault: asyncHandler(async (req: Request, res: Response) => {
    const { id } = setDefaultIdSchema.parse(req.body);
    const currency = await CurrencyModel.setDefault(id);
    if (!currency) throw new AppError("Currency not found.", 404);

    return res.status(200).json({
      success: true,
      message: `${currency.code} set as default currency.`,
      data: { currency },
    });
  }),

  delete: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const existing = await CurrencyModel.findById(id);
    if (!existing) throw new AppError("Currency not found.", 404);
    if (existing.is_default) {
      throw new AppError("Cannot delete the default currency. Set another default first.", 400);
    }

    await CurrencyModel.delete(id);
    return res.status(200).json({
      success: true,
      message: "Currency deleted successfully.",
    });
  }),
};
