import type { Request, Response } from "express";
import { LanguageModel } from "../models/language.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  createLanguageSchema,
  numericIdSchema,
  setDefaultIdSchema,
  updateLanguageSchema,
} from "../validators/i18n.validator";

export const LanguageController = {
  list: asyncHandler(async (req: Request, res: Response) => {
    const activeOnly = req.query.active_only === "true";
    const languages = await LanguageModel.list(activeOnly);
    return res.status(200).json({
      success: true,
      data: { languages },
    });
  }),

  getDefault: asyncHandler(async (_req: Request, res: Response) => {
    const language = await LanguageModel.findDefault();
    if (!language) throw new AppError("No default language configured.", 404);
    return res.status(200).json({
      success: true,
      data: { language },
    });
  }),

  getById: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const language = await LanguageModel.findById(id);
    if (!language) throw new AppError("Language not found.", 404);
    return res.status(200).json({
      success: true,
      data: { language },
    });
  }),

  create: asyncHandler(async (req: Request, res: Response) => {
    const body = createLanguageSchema.parse(req.body);
    const existing = await LanguageModel.findByCode(body.code);
    if (existing) {
      throw new AppError(`Language with code '${body.code}' already exists.`, 409);
    }

    const language = await LanguageModel.create({
      name: body.name,
      code: body.code,
      rtl: body.rtl,
      isActive: body.is_active,
      isDefault: body.is_default,
      flag: body.flag,
    });

    return res.status(201).json({
      success: true,
      message: "Language created successfully.",
      data: { language },
    });
  }),

  update: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const body = updateLanguageSchema.parse(req.body);
    const existing = await LanguageModel.findById(id);
    if (!existing) throw new AppError("Language not found.", 404);

    if (existing.is_default && body.is_active === false) {
      throw new AppError("Cannot deactivate the default language.", 400);
    }

    const language = await LanguageModel.update(id, {
      name: body.name,
      code: body.code,
      rtl: body.rtl,
      isActive: body.is_active,
      isDefault: body.is_default,
      flag: body.flag,
    });

    return res.status(200).json({
      success: true,
      message: "Language updated successfully.",
      data: { language },
    });
  }),

  setDefault: asyncHandler(async (req: Request, res: Response) => {
    const { id } = setDefaultIdSchema.parse(req.body);
    const language = await LanguageModel.setDefault(id);
    if (!language) throw new AppError("Language not found.", 404);

    return res.status(200).json({
      success: true,
      message: `${language.name} set as default language.`,
      data: { language },
    });
  }),

  delete: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const existing = await LanguageModel.findById(id);
    if (!existing) throw new AppError("Language not found.", 404);
    if (existing.is_default) {
      throw new AppError("Cannot delete the default language. Set another default first.", 400);
    }

    await LanguageModel.delete(id);
    return res.status(200).json({
      success: true,
      message: "Language deleted successfully.",
    });
  }),
};
