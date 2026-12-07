import type { Request, Response } from "express";
import { ProductCommentModel } from "../models/product-comment.model";
import { ProductLikeModel } from "../models/product-like.model";
import { ProductModel } from "../models/product.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  createCommentSchema,
  listCommentsQuerySchema,
} from "../validators/catalog.validator";
import { numericIdSchema } from "../validators/i18n.validator";

async function resolveProductId(idOrSlug: string): Promise<number> {
  const product = await ProductModel.findByIdOrSlug(idOrSlug, { onlyEnabled: false });
  if (!product) throw new AppError("Product not found.", 404);
  return product.id;
}

export const ProductInteractionController = {
  /* ==================== LIKES ==================== */
  getLikeStatus: asyncHandler(async (req: Request, res: Response) => {
    const productId = await resolveProductId(String(req.params.id ?? ""));
    const status = await ProductLikeModel.getStatus(productId, req.user?.sub);
    return res.status(200).json({
      success: true,
      data: status,
    });
  }),

  likeProduct: asyncHandler(async (req: Request, res: Response) => {
    const productId = await resolveProductId(String(req.params.id ?? ""));
    await ProductLikeModel.like(productId, req.user!.sub);
    const status = await ProductLikeModel.getStatus(productId, req.user!.sub);
    return res.status(200).json({
      success: true,
      message: "Product liked.",
      data: status,
    });
  }),

  unlikeProduct: asyncHandler(async (req: Request, res: Response) => {
    const productId = await resolveProductId(String(req.params.id ?? ""));
    await ProductLikeModel.unlike(productId, req.user!.sub);
    const status = await ProductLikeModel.getStatus(productId, req.user!.sub);
    return res.status(200).json({
      success: true,
      message: "Product unliked.",
      data: status,
    });
  }),

  /* ==================== COMMENTS ==================== */
  listComments: asyncHandler(async (req: Request, res: Response) => {
    const productId = await resolveProductId(String(req.params.id ?? ""));
    const { page, limit } = listCommentsQuerySchema.parse(req.query);
    const { items, total } = await ProductCommentModel.listByProduct(productId, page, limit);

    return res.status(200).json({
      success: true,
      data: {
        comments: items,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      },
    });
  }),

  createComment: asyncHandler(async (req: Request, res: Response) => {
    const productId = await resolveProductId(String(req.params.id ?? ""));
    const { content } = createCommentSchema.parse(req.body);
    const comment = await ProductCommentModel.create(productId, req.user!.sub, content);

    return res.status(201).json({
      success: true,
      message: "Comment posted successfully.",
      data: { comment },
    });
  }),

  updateComment: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const { content } = createCommentSchema.parse(req.body);

    const existing = await ProductCommentModel.findById(id);
    if (!existing) throw new AppError("Comment not found.", 404);
    if (existing.user_id !== req.user!.sub) {
      throw new AppError("You can only edit your own comments.", 403);
    }

    const updated = await ProductCommentModel.update(id, content);
    return res.status(200).json({
      success: true,
      message: "Comment updated successfully.",
      data: { comment: updated },
    });
  }),

  deleteComment: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const existing = await ProductCommentModel.findById(id);
    if (!existing) throw new AppError("Comment not found.", 404);

    const isOwner = existing.user_id === req.user!.sub;
    const isAdmin = req.user!.role === "admin";
    if (!isOwner && !isAdmin) {
      throw new AppError("You do not have permission to delete this comment.", 403);
    }

    await ProductCommentModel.delete(id);
    return res.status(200).json({
      success: true,
      message: "Comment deleted successfully.",
    });
  }),
};
