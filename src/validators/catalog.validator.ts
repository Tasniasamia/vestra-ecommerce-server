import { z } from "zod";
import { localizedStringSchema } from "./i18n.validator";

export const statusSchema = z.enum(["enable", "disable"]);

/* ---------------- Categories ---------------- */
export const createCategorySchema = z.object({
  slug: z
    .string()
    .trim()
    .min(1, "Slug is required")
    .max(120)
    .regex(/^[a-zA-Z0-9-]+$/, "Slug can only contain letters, numbers, and hyphens")
    .transform((v) => v.toLowerCase()),
  name: localizedStringSchema,
  title: localizedStringSchema.optional().default({}),
  description: z.record(z.string(), z.string()).optional().default({}),
  image_url: z.string().trim().optional().default(""),
  image_id: z.coerce.number().int().positive().nullable().optional().default(null),
  status: statusSchema.optional().default("enable"),
  sort_order: z.coerce.number().int().min(0).optional().default(0),
});

export const updateCategorySchema = z.object({
  slug: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[a-zA-Z0-9-]+$/)
    .transform((v) => v.toLowerCase())
    .optional(),
  name: localizedStringSchema.optional(),
  title: z.record(z.string(), z.string()).optional(),
  description: z.record(z.string(), z.string()).optional(),
  image_url: z.string().trim().optional(),
  image_id: z.coerce.number().int().positive().nullable().optional(),
  status: statusSchema.optional(),
  sort_order: z.coerce.number().int().min(0).optional(),
});

export const toggleStatusSchema = z.object({
  status: statusSchema,
});

/* ---------------- Products ---------------- */
const productImageSchema = z.object({
  id: z.coerce.number().int(),
  url: z.string().trim().min(1),
});

const productVariantSchema = z.object({
  id: z.string().trim().min(1),
  size: z.string().trim().min(1),
  color: z.string().trim().optional(),
  stock: z.coerce.number().int().min(0).default(0),
  price: z.coerce.number().min(0).optional(),
  available: z.boolean().default(true),
});

const productDetailedInfoSchema = z
  .object({
    badge: z.string().trim().optional(),
    fit_note: z.string().trim().optional(),
    accordion: z
      .array(
        z.object({
          title: z.string().trim().min(1),
          body: z.string().trim().min(1),
        }),
      )
      .optional(),
    hotspots: z
      .array(
        z.object({
          left: z.coerce.number(),
          top: z.coerce.number(),
          label: z.string().trim(),
          copy: z.string().trim(),
        }),
      )
      .optional(),
  })
  .optional();

const baseProductFields = {
  slug: z
    .string()
    .trim()
    .min(1, "Slug is required")
    .max(160)
    .regex(/^[a-zA-Z0-9-]+$/, "Slug can only contain letters, numbers, and hyphens")
    .transform((v) => v.toLowerCase()),
  name: localizedStringSchema,
  title: localizedStringSchema.optional().default({}),
  description: z.record(z.string(), z.string()).optional().default({}),
  detailed_info: productDetailedInfoSchema.default({}),
  thumbnail_url: z.string().trim().optional().default(""),
  thumbnail_id: z.coerce.number().int().positive().nullable().optional().default(null),
  images: z.array(productImageSchema).optional().default([]),
  price: z.coerce.number().positive("Price must be greater than 0"),
  discount_price: z.coerce.number().min(0).nullable().optional().default(null),
  stock_quantity: z.coerce.number().int().min(0).optional().default(0),
  rating: z.coerce.number().min(0).max(5).optional().default(0),
  reviews_count: z.coerce.number().int().min(0).optional().default(0),
  category_id: z.coerce.number().int().positive("Valid category is required").nullable().optional().default(null),
  product_type: z.string().trim().min(1, "Product type is required").max(80),
  subcategory: z.string().trim().max(100).optional().default(""),
  attributes: z.record(z.string(), z.string()).optional().default({}),
  variants: z.array(productVariantSchema).optional().default([]),
  status: statusSchema.optional().default("enable"),
  hoodie_validation: z.record(z.string(), z.unknown()).nullable().optional().default(null),
};

export const createProductSchema = z
  .object(baseProductFields)
  .refine(
    (data) => {
      if (data.discount_price !== null && data.discount_price !== undefined) {
        return data.discount_price <= data.price;
      }
      return true;
    },
    { message: "Discount price cannot exceed regular price", path: ["discount_price"] },
  )
  .refine(
    (data) => {
      const t = data.product_type.trim().toLowerCase();
      if (t === "shoes" || t === "hoodie" || t === "t-shirt") {
        return data.subcategory.trim().length > 0;
      }
      return true;
    },
    {
      message: "Subcategory is required for Shoes, Hoodie, and T-Shirt product types",
      path: ["subcategory"],
    },
  );

export const updateProductSchema = z
  .object({
    slug: baseProductFields.slug.optional(),
    name: localizedStringSchema.optional(),
    title: z.record(z.string(), z.string()).optional(),
    description: z.record(z.string(), z.string()).optional(),
    detailed_info: productDetailedInfoSchema,
    thumbnail_url: z.string().trim().optional(),
    thumbnail_id: z.coerce.number().int().positive().nullable().optional(),
    images: z.array(productImageSchema).optional(),
    price: z.coerce.number().positive().optional(),
    discount_price: z.coerce.number().min(0).nullable().optional(),
    stock_quantity: z.coerce.number().int().min(0).optional(),
    rating: z.coerce.number().min(0).max(5).optional(),
    reviews_count: z.coerce.number().int().min(0).optional(),
    category_id: z.coerce.number().int().positive().nullable().optional(),
    product_type: z.string().trim().min(1).max(80).optional(),
    subcategory: z.string().trim().max(100).optional(),
    attributes: z.record(z.string(), z.string()).optional(),
    variants: z.array(productVariantSchema).optional(),
    status: statusSchema.optional(),
    hoodie_validation: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .refine(
    (data) => {
      if (data.price !== undefined && data.discount_price !== null && data.discount_price !== undefined) {
        return data.discount_price <= data.price;
      }
      return true;
    },
    { message: "Discount price cannot exceed regular price", path: ["discount_price"] },
  );

export const listProductQuerySchema = z.object({
  category_id: z.coerce.number().int().positive().optional(),
  category: z.string().trim().max(120).optional(),
  type: z.string().trim().max(80).optional(),
  subcategory: z.string().trim().max(100).optional(),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  sort_by: z
    .enum(["created_at", "updated_at", "price", "discount_price", "stock_quantity", "slug", "id", "p.created_at", "p.price"])
    .optional()
    .default("created_at"),
  sort_dir: z.enum(["asc", "desc"]).optional().default("desc"),
  min_price: z.coerce.number().min(0).optional(),
  max_price: z.coerce.number().min(0).optional(),
  rating: z.coerce.number().int().min(1).max(5).optional(),
});

/* ---------------- Looks ---------------- */
const lookProductItemSchema = z.object({
  product_id: z.coerce.number().int().positive(),
  pin_left: z.coerce.number().min(0).max(100).optional().default(50),
  pin_top: z.coerce.number().min(0).max(100).optional().default(50),
  sort_order: z.coerce.number().int().min(0).optional().default(0),
});

export const createLookSchema = z.object({
  name: localizedStringSchema,
  title: z.record(z.string(), z.string()).optional().default({}),
  image_url: z.string().trim().min(1, "Main look image is required"),
  image_id: z.coerce.number().int().positive().nullable().optional().default(null),
  product_ids: z.array(z.coerce.number().int().positive()).optional(),
  products: z.array(lookProductItemSchema).optional(),
  status: statusSchema.optional().default("enable"),
  sort_order: z.coerce.number().int().min(0).optional().default(0),
});

export const updateLookSchema = z.object({
  name: localizedStringSchema.optional(),
  title: z.record(z.string(), z.string()).optional(),
  image_url: z.string().trim().min(1).optional(),
  image_id: z.coerce.number().int().positive().nullable().optional(),
  product_ids: z.array(z.coerce.number().int().positive()).optional(),
  products: z.array(lookProductItemSchema).optional(),
  status: statusSchema.optional(),
  sort_order: z.coerce.number().int().min(0).optional(),
});

/* ---------------- Comments ---------------- */
export const createCommentSchema = z.object({
  content: z
    .string({ required_error: "Comment content is required" })
    .trim()
    .min(2, "Comment must be at least 2 characters")
    .max(2000, "Comment cannot exceed 2000 characters"),
});

export const listCommentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
