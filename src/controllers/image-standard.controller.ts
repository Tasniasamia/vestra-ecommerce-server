import type { Request, Response } from "express";
import { ImageStandardModel } from "../models/image-standard.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  createImageStandardSchema,
  toggleStandardStatusSchema,
  updateImageStandardSchema,
} from "../validators/image-compliance.validator";

function sendSuccess(res: Response, message: string, data?: unknown, status = 200) {
  return res.status(status).json({ success: true, message, ...(data !== undefined ? { data } : {}) });
}

export const ImageStandardController = {
  list: asyncHandler(async (req: Request, res: Response) => {
    const productType = typeof req.query.product_type === "string" ? req.query.product_type : undefined;
    const categoryId = req.query.category_id ? Number(req.query.category_id) : undefined;
    const onlyActive = req.query.active_only === "true";

    const standards = await ImageStandardModel.list({
      productType,
      categoryId: Number.isFinite(categoryId) ? categoryId : undefined,
      onlyActive,
    });
    return sendSuccess(res, "Image standards fetched successfully.", { standards });
  }),

  resolve: asyncHandler(async (req: Request, res: Response) => {
    const productType = typeof req.query.product_type === "string" ? req.query.product_type : "";
    if (!productType.trim()) {
      throw new AppError("product_type query parameter is required.", 400);
    }
    const categoryId = req.query.category_id ? Number(req.query.category_id) : null;
    const standard = await ImageStandardModel.resolveForProduct(
      productType,
      Number.isFinite(categoryId) ? categoryId : null,
    );
    return sendSuccess(res, "Resolved active image standard.", { standard });
  }),

  getById: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AppError("Invalid standard ID.", 400);
    const standard = await ImageStandardModel.findById(id);
    if (!standard) throw new AppError("Image standard not found.", 404);
    return sendSuccess(res, "Image standard fetched.", { standard });
  }),

  create: asyncHandler(async (req: Request, res: Response) => {
    const body = createImageStandardSchema.parse(req.body);
    const standard = await ImageStandardModel.create({
      name: body.name,
      description: body.description,
      categoryId: body.category_id ?? null,
      productType: body.product_type,
      isActive: body.is_active,
      requiredProductCount: body.required_product_count,
      allowedAngles: body.allowed_angles,
      allowHumanModel: body.allow_human_model,
      backgroundRequirement: body.background_requirement,
      requireFullVisibility: body.require_full_visibility,
      aspectRatio: body.aspect_ratio,
      aspectRatioTolerance: body.aspect_ratio_tolerance,
      minWidth: body.min_width,
      minHeight: body.min_height,
      allowedObjects: body.allowed_objects,
      forbiddenObjects: body.forbidden_objects,
      customRules: body.custom_rules,
      mandatoryRules: body.mandatory_rules,
      referenceImages: body.reference_images,
      minConfidence: body.min_confidence,
    });
    return sendSuccess(res, "Image standard created successfully.", { standard }, 201);
  }),

  update: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AppError("Invalid standard ID.", 400);
    const body = updateImageStandardSchema.parse(req.body);
    const updated = await ImageStandardModel.update(id, {
      name: body.name,
      description: body.description,
      categoryId: body.category_id,
      productType: body.product_type,
      isActive: body.is_active,
      requiredProductCount: body.required_product_count,
      allowedAngles: body.allowed_angles,
      allowHumanModel: body.allow_human_model,
      backgroundRequirement: body.background_requirement,
      requireFullVisibility: body.require_full_visibility,
      aspectRatio: body.aspect_ratio,
      aspectRatioTolerance: body.aspect_ratio_tolerance,
      minWidth: body.min_width,
      minHeight: body.min_height,
      allowedObjects: body.allowed_objects,
      forbiddenObjects: body.forbidden_objects,
      customRules: body.custom_rules,
      mandatoryRules: body.mandatory_rules,
      referenceImages: body.reference_images,
      minConfidence: body.min_confidence,
    });
    if (!updated) throw new AppError("Image standard not found.", 404);
    return sendSuccess(res, "Image standard updated (version incremented).", { standard: updated });
  }),

  toggleStatus: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AppError("Invalid standard ID.", 400);
    const { is_active } = toggleStandardStatusSchema.parse(req.body);
    const updated = await ImageStandardModel.setActive(id, is_active);
    if (!updated) throw new AppError("Image standard not found.", 404);
    return sendSuccess(res, `Image standard ${is_active ? "enabled" : "disabled"}.`, {
      standard: updated,
    });
  }),

  remove: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AppError("Invalid standard ID.", 400);
    const deleted = await ImageStandardModel.remove(id);
    if (!deleted) throw new AppError("Image standard not found.", 404);
    return sendSuccess(res, "Image standard deleted.");
  }),
};
