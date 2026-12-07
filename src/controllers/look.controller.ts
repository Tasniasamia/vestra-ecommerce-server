import type { Request, Response } from "express";
import { LookModel, type LookProductAssociationInput } from "../models/look.model";
import { ProductModel } from "../models/product.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  createLookSchema,
  toggleStatusSchema,
  updateLookSchema,
} from "../validators/catalog.validator";
import { numericIdSchema } from "../validators/i18n.validator";

function normalizeLookProducts(
  products?: LookProductAssociationInput[],
  productIds?: number[],
): LookProductAssociationInput[] | undefined {
  if (products !== undefined) return products;
  if (productIds !== undefined) {
    return productIds.map((id, idx) => ({
      product_id: id,
      pin_left: 50,
      pin_top: Math.min(82, 24 + idx * 24),
      sort_order: idx,
    }));
  }
  return undefined;
}

async function assertProductsExist(items: LookProductAssociationInput[]) {
  const uniqueIds = Array.from(new Set(items.map((i) => i.product_id)));
  if (uniqueIds.length === 0) return;
  const found = await ProductModel.findExistingIds(uniqueIds);
  const foundSet = new Set(found);
  const missing = uniqueIds.filter((id) => !foundSet.has(id));
  if (missing.length > 0) {
    throw new AppError(`Some associated products do not exist: ${missing.join(", ")}`, 400);
  }
}

export const LookController = {
  /** Public: only enabled looks with populated enabled products. */
  listPublic: asyncHandler(async (_req: Request, res: Response) => {
    const looks = await LookModel.list({ onlyEnabled: true });
    return res.status(200).json({
      success: true,
      data: { looks },
    });
  }),

  /** Admin: all looks with all associated product details. */
  listAdmin: asyncHandler(async (_req: Request, res: Response) => {
    const looks = await LookModel.list({ onlyEnabled: false });
    return res.status(200).json({
      success: true,
      data: { looks },
    });
  }),

  getById: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const isAdmin = req.user?.role === "admin";
    const look = await LookModel.findById(id, !isAdmin);
    if (!look) throw new AppError("Look not found.", 404);

    return res.status(200).json({
      success: true,
      data: { look },
    });
  }),

  create: asyncHandler(async (req: Request, res: Response) => {
    const body = createLookSchema.parse(req.body);
    const normalizedProducts = normalizeLookProducts(body.products, body.product_ids) ?? [];
    await assertProductsExist(normalizedProducts);

    const look = await LookModel.create({
      name: body.name,
      title: body.title,
      imageUrl: body.image_url,
      imageId: body.image_id,
      status: body.status,
      sortOrder: body.sort_order,
      products: normalizedProducts,
    });

    return res.status(201).json({
      success: true,
      message: "Look created successfully.",
      data: { look },
    });
  }),

  update: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const body = updateLookSchema.parse(req.body);

    const existing = await LookModel.findById(id, false);
    if (!existing) throw new AppError("Look not found.", 404);

    const normalizedProducts = normalizeLookProducts(body.products, body.product_ids);
    if (normalizedProducts !== undefined) {
      await assertProductsExist(normalizedProducts);
    }

    const look = await LookModel.update(id, {
      name: body.name,
      title: body.title,
      imageUrl: body.image_url,
      imageId: body.image_id,
      status: body.status,
      sortOrder: body.sort_order,
      products: normalizedProducts,
    });

    return res.status(200).json({
      success: true,
      message: "Look updated successfully.",
      data: { look },
    });
  }),

  toggleStatus: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const { status } = toggleStatusSchema.parse(req.body);
    const look = await LookModel.update(id, { status });
    if (!look) throw new AppError("Look not found.", 404);

    return res.status(200).json({
      success: true,
      message: `Look ${status === "enable" ? "enabled" : "disabled"}.`,
      data: { look },
    });
  }),

  delete: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const deleted = await LookModel.delete(id);
    if (!deleted) throw new AppError("Look not found.", 404);

    return res.status(200).json({
      success: true,
      message: "Look deleted successfully.",
    });
  }),
};
