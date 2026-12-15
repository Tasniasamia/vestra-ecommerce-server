import type { Request, Response } from "express";
import { CategoryModel } from "../models/category.model";
import { ProductModel } from "../models/product.model";
import { HoodieVisionService, type HoodieValidationResult } from "../services/hoodie-vision.service";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  createProductSchema,
  listProductQuerySchema,
  toggleStatusSchema,
  updateProductSchema,
} from "../validators/catalog.validator";
import { numericIdSchema } from "../validators/i18n.validator";

async function assertEnabledCategory(categoryId?: number | null) {
  if (categoryId === undefined || categoryId === null) return;
  const cat = await CategoryModel.findById(categoryId);
  if (!cat) {
    throw new AppError("Selected category does not exist.", 400);
  }
  if (cat.status !== "enable") {
    throw new AppError(
      "Cannot assign a product to a disabled category. Please select an enabled category.",
      400,
    );
  }
}

export const ProductController = {
  /** Public: only enabled products with joined category, likes_count, comments_count. */
  listPublic: asyncHandler(async (req: Request, res: Response) => {
    const filters = listProductQuerySchema.parse(req.query);
    const { items, total } = await ProductModel.list({
      onlyEnabled: true,
      categoryId: filters.category_id,
      categorySlug: filters.category,
      productType: filters.type,
      subcategory: filters.subcategory,
      search: filters.search,
      page: filters.page,
      limit: filters.limit,
      userId: req.user?.sub,
      sortBy: filters.sort_by?.startsWith("p.") ? filters.sort_by : `p.${filters.sort_by}`,
      sortDir: filters.sort_dir,
      minPrice: filters.min_price,
      maxPrice: filters.max_price,
      rating: filters.rating,
    });

    return res.status(200).json({
      success: true,
      data: {
        products: items,
        pagination: {
          page: filters.page,
          limit: filters.limit,
          total,
          totalPages: Math.ceil(total / filters.limit),
        },
      },
    });
  }),

  /** Admin: all products (enabled + disabled). */
  listAdmin: asyncHandler(async (req: Request, res: Response) => {
    const filters = listProductQuerySchema.parse(req.query);
    const { items, total } = await ProductModel.list({
      onlyEnabled: false,
      categoryId: filters.category_id,
      categorySlug: filters.category,
      productType: filters.type,
      subcategory: filters.subcategory,
      search: filters.search,
      page: filters.page,
      limit: filters.limit,
      userId: req.user?.sub,
      sortBy: filters.sort_by?.startsWith("p.") ? filters.sort_by : `p.${filters.sort_by}`,
      sortDir: filters.sort_dir,
      minPrice: filters.min_price,
      maxPrice: filters.max_price,
      rating: filters.rating,
    });

    return res.status(200).json({
      success: true,
      data: {
        products: items,
        pagination: {
          page: filters.page,
          limit: filters.limit,
          total,
          totalPages: Math.ceil(total / filters.limit),
        },
      },
    });
  }),

  getByIdOrSlug: asyncHandler(async (req: Request, res: Response) => {
    const key = String(req.params.id ?? "").trim();
    const isAdmin = req.user?.role === "admin";
    const product = await ProductModel.findByIdOrSlug(key, {
      onlyEnabled: !isAdmin,
      userId: req.user?.sub,
    });
    if (!product) throw new AppError("Product not found.", 404);

    return res.status(200).json({
      success: true,
      data: { product },
    });
  }),

  create: asyncHandler(async (req: Request, res: Response) => {
    const body = createProductSchema.parse(req.body);

    const existingSlug = await ProductModel.findByIdOrSlug(body.slug);
    if (existingSlug) {
      throw new AppError(`Product with slug '${body.slug}' already exists.`, 409);
    }

    await assertEnabledCategory(body.category_id);

    const product = await ProductModel.create({
      slug: body.slug,
      name: body.name,
      title: body.title,
      description: body.description,
      detailedInfo: body.detailed_info,
      thumbnailUrl: body.thumbnail_url,
      thumbnailId: body.thumbnail_id,
      images: body.images,
      price: body.price,
      discountPrice: body.discount_price,
      stockQuantity: body.stock_quantity,
      rating: body.rating,
      reviewsCount: body.reviews_count,
      categoryId: body.category_id,
      productType: body.product_type,
      subcategory: body.subcategory,
      attributes: body.attributes,
      variants: body.variants,
      status: body.status,
      hoodieValidation: (body.hoodie_validation as HoodieValidationResult | null) ?? null,
    });

    return res.status(201).json({
      success: true,
      message: "Product created successfully.",
      data: { product },
    });
  }),

  update: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const body = updateProductSchema.parse(req.body);

    const existing = await ProductModel.findByIdOrSlug(String(id));
    if (!existing) throw new AppError("Product not found.", 404);

    if (body.slug && body.slug.toLowerCase() !== existing.slug.toLowerCase()) {
      const clash = await ProductModel.findByIdOrSlug(body.slug);
      if (clash) throw new AppError(`Product with slug '${body.slug}' already exists.`, 409);
    }

    // Enforce enabled category only if category_id is being changed/assigned
    if (body.category_id !== undefined && body.category_id !== existing.category_id) {
      await assertEnabledCategory(body.category_id);
    }

    // Enforce conditional Shoes/Hoodie/T-Shirt subcategory validation on merged state
    const nextType = (body.product_type ?? existing.product_type).trim().toLowerCase();
    const nextSub = (body.subcategory ?? existing.subcategory).trim();
    if ((nextType === "shoes" || nextType === "hoodie" || nextType === "t-shirt") && !nextSub) {
      throw new AppError("Subcategory is required for Shoes, Hoodie, and T-Shirt product types.", 400);
    }

    const product = await ProductModel.update(id, {
      slug: body.slug,
      name: body.name,
      title: body.title,
      description: body.description,
      detailedInfo: body.detailed_info,
      thumbnailUrl: body.thumbnail_url,
      thumbnailId: body.thumbnail_id,
      images: body.images,
      price: body.price,
      discountPrice: body.discount_price,
      stockQuantity: body.stock_quantity,
      rating: body.rating,
      reviewsCount: body.reviews_count,
      categoryId: body.category_id,
      productType: body.product_type,
      subcategory: body.subcategory,
      attributes: body.attributes,
      variants: body.variants,
      status: body.status,
      hoodieValidation:
        body.hoodie_validation !== undefined
          ? ((body.hoodie_validation as HoodieValidationResult | null) ?? null)
          : undefined,
    });

    return res.status(200).json({
      success: true,
      message: "Product updated successfully.",
      data: { product },
    });
  }),

  toggleStatus: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const { status } = toggleStatusSchema.parse(req.body);
    const product = await ProductModel.update(id, { status });
    if (!product) throw new AppError("Product not found.", 404);

    return res.status(200).json({
      success: true,
      message: `Product ${status === "enable" ? "enabled" : "disabled"}.`,
      data: { product },
    });
  }),

  delete: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const deleted = await ProductModel.delete(id);
    if (!deleted) throw new AppError("Product not found.", 404);

    return res.status(200).json({
      success: true,
      message: "Product deleted successfully.",
    });
  }),

  /** POST /api/v1/products/validate-hoodie-thumbnail — Modular AI/manual hoodie image check. */
  validateHoodieThumbnail: asyncHandler(async (req: Request, res: Response) => {
    if (!req.file) {
      throw new AppError("file is required (multipart field name must be 'file').", 400);
    }

    const validation = await HoodieVisionService.validateThumbnail(req.file);
    return res.status(200).json({
      success: true,
      data: { validation },
    });
  }),
};
