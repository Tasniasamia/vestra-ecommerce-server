import type { Request, Response } from "express";
import { SiteSettingsModel, toSiteSettingsResponse } from "../models/site-settings.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  upsertPageSettingSchema,
  upsertSiteSettingsSchema,
} from "../validators/payment-settings.validator";

export const SiteSettingsController = {
  /** Public site settings (safe fields only). */
  getPublic: asyncHandler(async (_req: Request, res: Response) => {
    const row = await SiteSettingsModel.getOrCreate();
    return res.status(200).json({
      success: true,
      data: {
        settings: toSiteSettingsResponse(row, false),
      },
    });
  }),

  /** Admin site settings (includes gateway configuration fields). */
  getAdmin: asyncHandler(async (_req: Request, res: Response) => {
    const row = await SiteSettingsModel.getOrCreate();
    return res.status(200).json({
      success: true,
      data: {
        settings: toSiteSettingsResponse(row, true),
      },
    });
  }),

  /** Admin upsert site settings. */
  upsert: asyncHandler(async (req: Request, res: Response) => {
    const body = upsertSiteSettingsSchema.parse(req.body);
    const updated = await SiteSettingsModel.upsert(body);
    return res.status(200).json({
      success: true,
      message: "Site settings updated successfully.",
      data: {
        settings: toSiteSettingsResponse(updated, true),
      },
    });
  }),

  /** Public page settings by slug. */
  getPage: asyncHandler(async (req: Request, res: Response) => {
    const slug = String(req.params.slug ?? "").trim();
    if (!slug) throw new AppError("Slug is required.", 400);
    const page = await SiteSettingsModel.getPageBySlug(slug);
    return res.status(200).json({
      success: true,
      data: {
        page: page ?? { slug, content: {} },
      },
    });
  }),

  /** Admin upsert page settings by slug. */
  upsertPage: asyncHandler(async (req: Request, res: Response) => {
    const slug = String(req.params.slug ?? "").trim();
    if (!slug) throw new AppError("Slug is required.", 400);
    const { content } = upsertPageSettingSchema.parse(req.body);
    const page = await SiteSettingsModel.upsertPage(slug, content);
    return res.status(200).json({
      success: true,
      message: "Page settings saved successfully.",
      data: { page },
    });
  }),
};
