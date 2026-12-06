import type { Request, Response } from "express";
import { TranslationModel } from "../models/translation.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import { bulkTranslationsSchema, upsertTranslationSchema } from "../validators/i18n.validator";

export const TranslationController = {
  list: asyncHandler(async (_req: Request, res: Response) => {
    const translations = await TranslationModel.list();
    return res.status(200).json({
      success: true,
      data: { translations },
    });
  }),

  getGroup: asyncHandler(async (_req: Request, res: Response) => {
    const translations = await TranslationModel.getGrouped();
    return res.status(200).json({
      success: true,
      data: { translations },
    });
  }),

  getByKey: asyncHandler(async (req: Request, res: Response) => {
    const key = decodeURIComponent(String(req.params.key ?? ""));
    const translation = await TranslationModel.findByKey(key);
    if (!translation) throw new AppError("Translation key not found.", 404);
    return res.status(200).json({
      success: true,
      data: { translation },
    });
  }),

  create: asyncHandler(async (req: Request, res: Response) => {
    const { key, values } = upsertTranslationSchema.parse(req.body);
    const translation = await TranslationModel.upsert(key, values);
    return res.status(201).json({
      success: true,
      message: "Translation saved successfully.",
      data: { translation },
    });
  }),

  updateByKey: asyncHandler(async (req: Request, res: Response) => {
    const key = decodeURIComponent(String(req.params.key ?? ""));
    const { values } = upsertTranslationSchema.parse({ key, values: req.body.values ?? req.body });
    const translation = await TranslationModel.upsert(key, values);
    return res.status(200).json({
      success: true,
      message: "Translation updated successfully.",
      data: { translation },
    });
  }),

  bulkUpdate: asyncHandler(async (req: Request, res: Response) => {
    const { items } = bulkTranslationsSchema.parse(req.body);
    const translations = await TranslationModel.bulkUpsert(items);
    return res.status(200).json({
      success: true,
      message: `${translations.length} translation(s) saved successfully.`,
      data: { translations },
    });
  }),

  deleteByKey: asyncHandler(async (req: Request, res: Response) => {
    const key = decodeURIComponent(String(req.params.key ?? ""));
    const deleted = await TranslationModel.deleteByKey(key);
    if (!deleted) throw new AppError("Translation key not found.", 404);
    return res.status(200).json({
      success: true,
      message: "Translation deleted successfully.",
    });
  }),
};
