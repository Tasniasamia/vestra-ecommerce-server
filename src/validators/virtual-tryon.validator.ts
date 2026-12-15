import { z } from "zod";

export const startGenerationSchema = z.object({
  product_id: z.number().int().positive().optional().nullable(),
  source_media_id: z.number().int().positive().optional().nullable(),
  source_image_url: z.string().url("source_image_url must be a valid URL"),
  product_type: z.string().min(1, "product_type is required"),
  category_id: z.number().int().positive().optional().nullable(),
  model_preference: z.enum(["male", "female", "any"]).default("any"),
});

export const approveGenerationSchema = z.object({
  note: z.string().max(500).optional(),
});

export const rejectGenerationSchema = z.object({
  note: z.string().max(500).optional(),
});

export const listGenerationsQuerySchema = z.object({
  product_id: z.coerce.number().int().positive().optional(),
  status: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30).optional(),
});