import { z } from "zod";

export const createPaymentMethodSchema = z.object({
  name: z.string().trim().min(1, "Payment method name is required").max(100),
  code: z
    .enum(["stripe", "sslcommerz", "razorpay", "cod"])
    .or(z.string().trim().min(2).max(32).transform((v) => v.toLowerCase())),
  logo_url: z.string().trim().optional().default(""),
  logo_id: z.coerce.number().int().positive().nullable().optional().default(null),
  enable: z.boolean().optional().default(true),
  credentials: z.record(z.string(), z.string()).optional().default({}),
});

export const updatePaymentMethodSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  code: z
    .enum(["stripe", "sslcommerz", "razorpay", "cod"])
    .or(z.string().trim().min(2).max(32).transform((v) => v.toLowerCase()))
    .optional(),
  logo_url: z.string().trim().optional(),
  logo_id: z.coerce.number().int().positive().nullable().optional(),
  enable: z.boolean().optional(),
  credentials: z.record(z.string(), z.string()).optional(),
});

export const upsertSiteSettingsSchema = z.object({
  site_name: z.string().trim().max(160).optional(),
  site_email: z.string().trim().max(255).optional(),
  site_phone: z.string().trim().max(64).optional(),
  site_logo: z.string().trim().optional(),
  site_address: z.string().trim().max(500).optional(),
  site_description: z.string().trim().max(1000).optional(),
  site_footer: z.string().trim().max(500).optional(),
  client_side_url: z.string().trim().max(500).optional(),
  server_side_url: z.string().trim().max(500).optional(),
  social_media_link: z
    .array(
      z.object({
        name: z.string().trim().min(1, "Social platform name is required").max(80),
        link: z.string().trim().url("Valid social link URL is required"),
      }),
    )
    .optional(),
  sslCommerze_store_id: z.string().trim().max(255).optional(),
  sslCommerze_store_password: z.string().trim().max(255).optional(),
  sslCommerze_success_url: z.string().trim().max(500).optional(),
  sslCommerze_failed_url: z.string().trim().max(500).optional(),
  sslCommerze_cancel_url: z.string().trim().max(500).optional(),
  stripe_publishable_key: z.string().trim().max(255).optional(),
  stripe_secret_key: z.string().trim().max(255).optional(),
  stripe_success_url: z.string().trim().max(500).optional(),
  stripe_failed_url: z.string().trim().max(500).optional(),
  stripe_cancel_url: z.string().trim().max(500).optional(),
  stripe_webhook_secret: z.string().trim().max(255).optional(),
});

export const upsertPageSettingSchema = z.object({
  content: z.record(z.string(), z.unknown()),
});
