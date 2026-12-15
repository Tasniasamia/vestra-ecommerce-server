import type { Request, Response } from "express";
import { VirtualTryOnGenerationService, type GenerationResult } from "../services/virtual-tryon/generation.service";
import { VirtualTryOnModel } from "../models/virtual-tryon.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  startGenerationSchema,
  approveGenerationSchema,
  rejectGenerationSchema,
  listGenerationsQuerySchema,
} from "../validators/virtual-tryon.validator";

function sendSuccess(res: Response, message: string, data?: unknown, status = 200) {
  return res.status(status).json({ success: true, message, ...(data !== undefined ? { data } : {}) });
}

export const VirtualTryOnController = {
  /**
   * POST /api/v1/virtual-tryon/generate
   * Start a virtual try-on generation
   */
  generate: asyncHandler(async (req: Request, res: Response) => {
    const body = startGenerationSchema.parse(req.body);
    const userId = req.user?.sub ?? "unknown";

    const result = await VirtualTryOnGenerationService.startGeneration({
      productId: body.product_id,
      sourceMediaId: body.source_media_id,
      sourceImageUrl: body.source_image_url,
      productType: body.product_type,
      categoryId: body.category_id,
      modelPreference: body.model_preference,
      userId,
    });

    return sendSuccess(res, "Virtual try-on generation started. Inspection pending.", {
      generation: result.record,
      generated_image_url: result.generatedImageUrl,
      generated_media_id: result.generatedMediaId,
    }, 201);
  }),

  /**
   * GET /api/v1/virtual-tryon/generations
   * List virtual try-on generations
   */
  listGenerations: asyncHandler(async (req: Request, res: Response) => {
    const query = listGenerationsQuerySchema.parse(req.query);
    const generations = await VirtualTryOnGenerationService.listGenerations({
      productId: query.product_id,
      status: query.status as any,
      limit: query.limit,
    });

    return sendSuccess(res, "Virtual try-on generations fetched.", { generations });
  }),

  /**
   * GET /api/v1/virtual-tryon/generations/:id
   * Get a single virtual try-on generation
   */
  getGeneration: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AppError("Invalid generation ID.", 400);

    const record = await VirtualTryOnGenerationService.getGeneration(id);
    if (!record) throw new AppError("Virtual try-on generation not found.", 404);

    return sendSuccess(res, "Virtual try-on generation fetched.", { generation: record });
  }),

  /**
   * POST /api/v1/virtual-tryon/generations/:id/inspect
   * Re-inspect the generated image
   */
  inspectGenerated: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AppError("Invalid generation ID.", 400);

    const record = await VirtualTryOnModel.findById(id);
    if (!record) throw new AppError("Virtual try-on generation not found.", 404);

    if (!record.generated_image_url || !record.generated_media_id) {
      throw new AppError("No generated image available for inspection.", 400);
    }

    const updatedRecord = await VirtualTryOnGenerationService.inspectGeneratedImage({
      recordId: id,
      generatedImageUrl: record.generated_image_url,
      productType: record.product_type,
    });

    return sendSuccess(res, "Generated image re-inspected.", { generation: updatedRecord });
  }),

  /**
   * POST /api/v1/virtual-tryon/generations/:id/approve
   * Approve a generated image (make it the official product thumbnail)
   */
  approve: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AppError("Invalid generation ID.", 400);
    const body = approveGenerationSchema.parse(req.body ?? {});

    const record = await VirtualTryOnModel.findById(id);
    if (!record) throw new AppError("Virtual try-on generation not found.", 404);

    if (!record.generated_image_url || !record.generated_media_id) {
      throw new AppError("No generated image to approve.", 400);
    }

    const updatedRecord = await VirtualTryOnGenerationService.approveGeneration(
      id,
      req.user?.sub ?? "unknown",
      body.note,
    );

    return sendSuccess(res, "Generated image approved and ready to use as product thumbnail.", {
      generation: updatedRecord,
    });
  }),

  /**
   * POST /api/v1/virtual-tryon/generations/:id/reject
   * Reject a generated image
   */
  reject: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AppError("Invalid generation ID.", 400);
    const body = rejectGenerationSchema.parse(req.body ?? {});

    const record = await VirtualTryOnModel.findById(id);
    if (!record) throw new AppError("Virtual try-on generation not found.", 404);

    const updatedRecord = await VirtualTryOnGenerationService.rejectGeneration(
      id,
      req.user?.sub ?? "unknown",
      body.note,
    );

    return sendSuccess(res, "Generated image rejected. Original product image preserved.", {
      generation: updatedRecord,
    });
  }),

  /**
   * POST /api/v1/virtual-tryon/generations/:id/retry
   * Retry generation with same parameters
   */
  retry: asyncHandler(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AppError("Invalid generation ID.", 400);

    const result = await VirtualTryOnGenerationService.retryGeneration(id);

    return sendSuccess(res, "Virtual try-on generation retried. Inspection pending.", {
      generation: result.record,
      generated_image_url: result.generatedImageUrl,
      generated_media_id: result.generatedMediaId,
    }, 201);
  }),
};