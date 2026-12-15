import { z } from "zod";

const referenceImageSchema = z.object({
  media_id: z.coerce.number().int().positive().nullable().optional(),
  url: z.string().url("Reference image URL must be valid"),
  label: z.string().trim().max(100).optional(),
});

export const createImageStandardSchema = z.object({
  name: z.string().trim().min(2, "Standard name is required").max(140),
  description: z.string().trim().max(1000).optional(),
  category_id: z.coerce.number().int().positive().nullable().optional(),
  product_type: z.string().trim().min(2, "Product type is required").max(80),
  is_active: z.boolean().optional(),
  required_product_count: z.coerce.number().int().min(1).max(20).optional(),
  allowed_angles: z.array(z.string().trim().min(1)).optional(),
  allow_human_model: z.boolean().optional(),
  background_requirement: z.enum(["clean_neutral", "white", "studio", "any"]).optional(),
  require_full_visibility: z.boolean().optional(),
  aspect_ratio: z.string().trim().max(20).optional(),
  aspect_ratio_tolerance: z.coerce.number().min(0.01).max(1).optional(),
  min_width: z.coerce.number().int().min(100).max(8000).optional(),
  min_height: z.coerce.number().int().min(100).max(8000).optional(),
  allowed_objects: z.array(z.string().trim().min(1)).optional(),
  forbidden_objects: z.array(z.string().trim().min(1)).optional(),
  custom_rules: z.array(z.string().trim().min(1)).optional(),
  mandatory_rules: z.array(z.string().trim().min(1)).optional(),
  reference_images: z.array(referenceImageSchema).optional(),
  min_confidence: z.coerce.number().min(0.1).max(1).optional(),
});

export const updateImageStandardSchema = createImageStandardSchema.partial();

export const toggleStandardStatusSchema = z.object({
  is_active: z.boolean(),
});

export const inspectImageSchema = z
  .object({
    media_id: z.coerce.number().int().positive().nullable().optional(),
    image_url: z.string().trim().url("image_url must be a valid URL").optional(),
    product_id: z.coerce.number().int().positive().nullable().optional(),
    product_type: z.string().trim().min(1, "product_type is required").max(80),
    category_id: z.coerce.number().int().positive().nullable().optional(),
    standard_id: z.coerce.number().int().positive().nullable().optional(),
    image_role: z.enum(["thumbnail", "gallery"]).optional(),
  })
  .refine((data) => Boolean(data.media_id || data.image_url), {
    message: "Either media_id or image_url is required.",
    path: ["image_url"],
  });

export const requestCorrectionSchema = z.object({
  custom_note: z.string().trim().max(600).optional(),
});

export const approveInspectionSchema = z.object({
  correction_id: z.coerce.number().int().positive().nullable().optional(),
  override: z.boolean().optional(),
  note: z.string().trim().max(500).optional(),
});

export const rejectInspectionSchema = z.object({
  note: z.string().trim().max(500).optional(),
});
