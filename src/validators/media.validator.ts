import { z } from "zod";

export const uploadMediaBodySchema = z.object({
  model_name: z
    .string({ required_error: "model_name is required" })
    .trim()
    .min(1, "model_name is required")
    .max(64, "model_name cannot exceed 64 characters")
    .regex(/^[a-zA-Z0-9_-]+$/, "model_name can only contain letters, numbers, underscores, and hyphens")
    .transform((v) => v.toLowerCase()),
  model_id: z
    .union([z.string().trim().max(64), z.number()])
    .optional()
    .transform((v) => (v === undefined || v === "" ? undefined : String(v))),
  folder: z
    .string()
    .trim()
    .max(255)
    .optional()
    .transform((v) => (v === "" ? undefined : v)),
});

export const mediaIdParamSchema = z.object({
  id: z.coerce.number().int().positive("Invalid media ID"),
});

export const listMediaQuerySchema = z.object({
  model_name: z.string().trim().max(64).optional(),
  model_id: z.string().trim().max(64).optional(),
  type: z.enum(["image", "video", "pdf", "file"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
