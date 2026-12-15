import type { Request, Response } from "express";
import { CategoryModel } from "../models/category.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  createCategorySchema,
  toggleStatusSchema,
  updateCategorySchema,
} from "../validators/catalog.validator";
import { numericIdSchema } from "../validators/i18n.validator";

export const CategoryController = {
  /** Public: only enabled categories with dynamic enabled product_count. */
  listPublic: asyncHandler(async (req: Request, res: Response) => {
    const search = typeof req.query.search === "string" ? req.query.search.trim() : undefined;
    const categories = await CategoryModel.list({ onlyEnabled: true, search });
    return res.status(200).json({
      success: true,
      data: { categories },
    });
  }),

  /** Admin: all categories (enabled + disabled) with live product counts. */
  listAdmin: asyncHandler(async (req: Request, res: Response) => {
    const search = typeof req.query.search === "string" ? req.query.search.trim() : undefined;
    const categories = await CategoryModel.list({ onlyEnabled: false, search });
    return res.status(200).json({
      success: true,
      data: { categories },
    });
  }),

  getByIdOrSlug: asyncHandler(async (req: Request, res: Response) => {
    const key = String(req.params.id ?? "").trim();
    const category = /^\d+$/.test(key)
      ? await CategoryModel.findById(Number(key))
      : await CategoryModel.findBySlug(key);
    if (!category) throw new AppError("Category not found.", 404);
    return res.status(200).json({
      success: true,
      data: { category },
    });
  }),

  create: asyncHandler(async (req: Request, res: Response) => {
    const body = createCategorySchema.parse(req.body);
    const existing = await CategoryModel.findBySlug(body.slug);
    if (existing) {
      throw new AppError(`Category with slug '${body.slug}' already exists.`, 409);
    }

    const category = await CategoryModel.create({
      slug: body.slug,
      name: body.name,
      title: body.title,
      description: body.description,
      imageUrl: body.image_url,
      imageId: body.image_id,
      status: body.status,
      sortOrder: body.sort_order,
    });

    return res.status(201).json({
      success: true,
      message: "Category created successfully.",
      data: { category },
    });
  }),

  update: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const body = updateCategorySchema.parse(req.body);

    const existing = await CategoryModel.findById(id);
    if (!existing) throw new AppError("Category not found.", 404);

    if (body.slug && body.slug.toLowerCase() !== existing.slug.toLowerCase()) {
      const clash = await CategoryModel.findBySlug(body.slug);
      if (clash) throw new AppError(`Category with slug '${body.slug}' already exists.`, 409);
    }

    const category = await CategoryModel.update(id, {
      slug: body.slug,
      name: body.name,
      title: body.title,
      description: body.description,
      imageUrl: body.image_url,
      imageId: body.image_id,
      status: body.status,
      sortOrder: body.sort_order,
    });

    return res.status(200).json({
      success: true,
      message: "Category updated successfully.",
      data: { category },
    });
  }),

  toggleStatus: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const { status } = toggleStatusSchema.parse(req.body);
    const category = await CategoryModel.update(id, { status });
    if (!category) throw new AppError("Category not found.", 404);

    return res.status(200).json({
      success: true,
      message: `Category ${status === "enable" ? "enabled" : "disabled"}.`,
      data: { category },
    });
  }),

  delete: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const deleted = await CategoryModel.delete(id);
    if (!deleted) throw new AppError("Category not found.", 404);

    return res.status(200).json({
      success: true,
      message: "Category deleted successfully.",
    });
  }),
};
