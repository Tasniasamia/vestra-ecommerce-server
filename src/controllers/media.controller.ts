import type { Request, Response } from "express";
import { MediaModel, toMediaResponse, toModelKeyedResponse } from "../models/media.model";
import { CloudinaryService, mapMediaType } from "../services/cloudinary.service";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  listMediaQuerySchema,
  mediaIdParamSchema,
  uploadMediaBodySchema,
} from "../validators/media.validator";

async function uploadAndPersistFile(
  file: Express.Multer.File,
  meta: { modelName: string; modelId?: string; folder?: string },
) {
  const folder = meta.folder || meta.modelName;

  const uploaded = await CloudinaryService.uploadBuffer(file.buffer, file.originalname, {
    folder,
    modelName: meta.modelName,
  });

  try {
    const record = await MediaModel.create({
      imageId: uploaded.publicId,
      publicUrl: uploaded.url,
      secureUrl: uploaded.secureUrl,
      resourceType: uploaded.resourceType,
      format: uploaded.format,
      type: mapMediaType(uploaded.resourceType, uploaded.format),
      modelName: meta.modelName,
      modelId: meta.modelId ?? null,
      folder,
      size: uploaded.bytes,
      width: uploaded.width,
      height: uploaded.height,
      originalName: file.originalname,
    });

    return {
      media: toMediaResponse(record),
      keyed: toModelKeyedResponse(record),
    };
  } catch (err) {
    // Best-effort cleanup on Cloudinary if PostgreSQL insert fails
    await CloudinaryService.destroy(uploaded.publicId, uploaded.resourceType).catch(() => {});
    throw err;
  }
}

export const MediaController = {
  /** POST /api/v1/media/upload — Upload a single file to Cloudinary + save in PostgreSQL media table */
  uploadFile: asyncHandler(async (req: Request, res: Response) => {
    if (!req.file) {
      throw new AppError("file is required (multipart field name must be 'file').", 400);
    }

    const body = uploadMediaBodySchema.parse(req.body);
    const result = await uploadAndPersistFile(req.file, {
      modelName: body.model_name,
      modelId: body.model_id,
      folder: body.folder,
    });

    return res.status(201).json({
      success: true,
      message: "File uploaded successfully.",
      data: result,
    });
  }),

  /** POST /api/v1/media/upload-multiple — Upload multiple files (field name: 'files') */
  uploadMultiple: asyncHandler(async (req: Request, res: Response) => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (files.length === 0) {
      throw new AppError("At least one file is required (multipart field name must be 'files').", 400);
    }

    const body = uploadMediaBodySchema.parse(req.body);
    const results = await Promise.all(
      files.map((file) =>
        uploadAndPersistFile(file, {
          modelName: body.model_name,
          modelId: body.model_id,
          folder: body.folder,
        }),
      ),
    );

    return res.status(201).json({
      success: true,
      message: `${results.length} file(s) uploaded successfully.`,
      data: {
        media: results.map((r) => r.media),
      },
    });
  }),

  /** GET /api/v1/media — List media with filters & pagination */
  list: asyncHandler(async (req: Request, res: Response) => {
    const filters = listMediaQuerySchema.parse(req.query);
    const { items, total } = await MediaModel.list({
      modelName: filters.model_name,
      modelId: filters.model_id,
      type: filters.type,
      page: filters.page,
      limit: filters.limit,
    });

    return res.status(200).json({
      success: true,
      message: "Media list fetched successfully.",
      data: {
        media: items.map(toMediaResponse),
        pagination: {
          page: filters.page,
          limit: filters.limit,
          total,
          totalPages: Math.ceil(total / filters.limit),
        },
      },
    });
  }),

  /** GET /api/v1/media/:id — Get single media item */
  getById: asyncHandler(async (req: Request, res: Response) => {
    const { id } = mediaIdParamSchema.parse(req.params);
    const record = await MediaModel.findById(id);
    if (!record) {
      throw new AppError("Media not found.", 404);
    }

    return res.status(200).json({
      success: true,
      message: "Media fetched successfully.",
      data: {
        media: toMediaResponse(record),
        keyed: toModelKeyedResponse(record),
      },
    });
  }),

  /** DELETE /api/v1/media/:id — Destroy asset on Cloudinary + remove from PostgreSQL */
  deleteById: asyncHandler(async (req: Request, res: Response) => {
    const { id } = mediaIdParamSchema.parse(req.params);
    const record = await MediaModel.findById(id);
    if (!record) {
      throw new AppError("Media not found.", 404);
    }

    try {
      await CloudinaryService.destroy(record.image_id, record.resource_type);
    } finally {
      await MediaModel.hardDelete(id);
    }

    return res.status(200).json({
      success: true,
      message: "Media deleted successfully (Cloudinary + database).",
    });
  }),
};
