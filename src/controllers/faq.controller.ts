import type { Request, Response } from "express";
import { FaqModel } from "../models/faq.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import {
  createFaqSchema,
  listFaqQuerySchema,
  numericIdSchema,
  updateFaqSchema,
} from "../validators/i18n.validator";

export const FaqController = {
  list: asyncHandler(async (req: Request, res: Response) => {
    const filters = listFaqQuerySchema.parse(req.query);
    const { items, total } = await FaqModel.list({
      activeOnly: filters.active_only,
      category: filters.category,
      search: filters.search,
      page: filters.page,
      limit: filters.limit,
    });

    return res.status(200).json({
      success: true,
      data: {
        faqs: items,
        pagination: {
          page: filters.page,
          limit: filters.limit,
          total,
          totalPages: Math.ceil(total / filters.limit),
        },
      },
    });
  }),

  getById: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const faq = await FaqModel.findById(id);
    if (!faq) throw new AppError("FAQ not found.", 404);

    return res.status(200).json({
      success: true,
      data: { faq },
    });
  }),

  create: asyncHandler(async (req: Request, res: Response) => {
    const body = createFaqSchema.parse(req.body);
    const faq = await FaqModel.create({
      question: body.question,
      answer: body.answer,
      category: body.category,
      sortOrder: body.sort_order,
      isActive: body.is_active,
    });

    return res.status(201).json({
      success: true,
      message: "FAQ created successfully.",
      data: { faq },
    });
  }),

  update: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const body = updateFaqSchema.parse(req.body);
    const faq = await FaqModel.update(id, {
      question: body.question,
      answer: body.answer,
      category: body.category,
      sortOrder: body.sort_order,
      isActive: body.is_active,
    });

    if (!faq) throw new AppError("FAQ not found.", 404);
    return res.status(200).json({
      success: true,
      message: "FAQ updated successfully.",
      data: { faq },
    });
  }),

  delete: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const deleted = await FaqModel.delete(id);
    if (!deleted) throw new AppError("FAQ not found.", 404);

    return res.status(200).json({
      success: true,
      message: "FAQ deleted successfully.",
    });
  }),
};
