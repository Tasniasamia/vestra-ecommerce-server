import type { Request, Response } from "express";
import { ImageComplianceModel, type InspectionStatus } from "../models/image-compliance.model";
import { ImageCorrectionService } from "../services/image-compliance/correction.service";
import { ImageInspectionService } from "../services/image-compliance/inspection.service";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  approveInspectionSchema,
  inspectImageSchema,
  rejectInspectionSchema,
  requestCorrectionSchema,
} from "../validators/image-compliance.validator";

function sendSuccess(res: Response, message: string, data?: unknown, status = 200) {
  return res.status(status).json({ success: true, message, ...(data !== undefined ? { data } : {}) });
}

export const ImageComplianceController = {
  inspect: asyncHandler(async (req: Request, res: Response) => {
    const body = inspectImageSchema.parse(req.body);
    const inspection = await ImageInspectionService.inspectAndPersist({
      mediaId: body.media_id ?? null,
      imageUrl: body.image_url,
      productId: body.product_id ?? null,
      productType: body.product_type,
      categoryId: body.category_id ?? null,
      standardId: body.standard_id ?? null,
      imageRole: body.image_role ?? "thumbnail",
    });
    return sendSuccess(res, inspection.message, { inspection }, 201);
  }),

  listInspections: asyncHandler(async (req: Request, res: Response) => {
    const productId = req.query.product_id ? Number(req.query.product_id) : undefined;
    const status = typeof req.query.status === "string" ? (req.query.status as InspectionStatus) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : 30;
    const inspections = await ImageComplianceModel.listInspections({
      productId: Number.isFinite(productId) ? productId : undefined,
      status,
      limit: Number.isFinite(limit) ? limit : 30,
    });
    return sendSuccess(res, "Inspection history fetched.", { inspections });
  }),

  getInspection: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AppError("Invalid inspection ID.", 400);
    const inspection = await ImageComplianceModel.findInspectionById(id);
    if (!inspection) throw new AppError("Inspection report not found.", 404);
    return sendSuccess(res, "Inspection report fetched.", { inspection });
  }),

  requestCorrection: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AppError("Invalid inspection ID.", 400);
    const body = requestCorrectionSchema.parse(req.body ?? {});
    const result = await ImageCorrectionService.requestCorrection(id, body.custom_note);
    return sendSuccess(
      res,
      "Corrected image generated and re-inspected. Awaiting admin approval.",
      result,
    );
  }),

  approve: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AppError("Invalid inspection ID.", 400);
    const body = approveInspectionSchema.parse(req.body ?? {});

    const existing = await ImageComplianceModel.findInspectionById(id);
    if (!existing) throw new AppError("Inspection report not found.", 404);

    let activeMediaId = existing.original_media_id;
    let activeImageUrl = existing.original_image_url;
    let decision: "approved" | "overridden" = body.override ? "overridden" : "approved";

    if (body.correction_id) {
      const targetCorrection = existing.corrections.find((c) => c.id === body.correction_id);
      if (!targetCorrection || targetCorrection.status !== "completed" || !targetCorrection.corrected_image_url) {
        throw new AppError("Requested corrected image attempt was not found or is incomplete.", 400);
      }
      activeMediaId = targetCorrection.corrected_media_id;
      activeImageUrl = targetCorrection.corrected_image_url;
      decision = "approved";
    }

    const updated = await ImageComplianceModel.updateInspectionStatus(id, "approved", {
      activeMediaId,
      activeImageUrl,
      reviewedBy: req.user?.sub ?? null,
      reviewDecision: decision,
      reviewNote: body.note ?? "",
    });

    return sendSuccess(
      res,
      body.correction_id
        ? "Corrected image approved as active product image (original preserved)."
        : decision === "overridden"
          ? "Original image approved via admin override."
          : "Image approved.",
      { inspection: updated },
    );
  }),

  reject: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AppError("Invalid inspection ID.", 400);
    const body = rejectInspectionSchema.parse(req.body ?? {});

    const existing = await ImageComplianceModel.findInspectionById(id);
    if (!existing) throw new AppError("Inspection report not found.", 404);

    const updated = await ImageComplianceModel.updateInspectionStatus(id, "rejected", {
      activeMediaId: existing.original_media_id,
      activeImageUrl: existing.original_image_url,
      reviewedBy: req.user?.sub ?? null,
      reviewDecision: "rejected",
      reviewNote: body.note ?? "",
    });

    return sendSuccess(res, "Image marked as rejected.", { inspection: updated });
  }),
};
