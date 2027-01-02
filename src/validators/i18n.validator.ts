import { z } from "zod";

export const localizedStringSchema = z
  .record(z.string().trim().min(1).max(10), z.string().trim())
  .transform((obj) => {
    // Normalize language codes (case-insensitive) so payloads never create
    // duplicate keys such as "en" and "EN".
    const normalized: Record<string, string> = {};
    for (const [key, value] of Object.entries(obj)) {
      const code = key.trim().toLowerCase();
      if (!code) continue;
      normalized[code] = value;
    }
    return normalized;
  })
  .refine(
    (obj) => Object.values(obj).some((v) => v.length > 0),
    { message: "At least one language value is required" },
  );

/** Transform language-keyed payloads to lowercase keys without requiring content. */
export function normalizeLocalizedMap(obj: Record<string, string>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    const code = key.trim().toLowerCase();
    if (!code) continue;
    normalized[code] = value;
  }
  return normalized;
}

export const numericIdSchema = z.object({
  id: z.coerce.number().int().positive("Invalid numeric ID"),
});

/* ---------------- Languages ---------------- */
export const createLanguageSchema = z.object({
  name: z.string().trim().min(1, "Language name is required").max(50),
  code: z
    .string()
    .trim()
    .min(2, "Language code must be 2–10 characters")
    .max(10)
    .regex(/^[a-zA-Z-]+$/, "Language code can only contain letters and hyphens")
    .transform((v) => v.toLowerCase()),
  rtl: z.boolean().optional().default(false),
  is_active: z.boolean().optional().default(true),
  is_default: z.boolean().optional().default(false),
  flag: z.string().trim().max(255).optional().default(""),
});

export const updateLanguageSchema = createLanguageSchema.partial();

export const setDefaultIdSchema = z.object({
  id: z.coerce.number().int().positive("Valid ID is required"),
});

/* ---------------- Currencies ---------------- */
export const createCurrencySchema = z.object({
  code: z
    .string()
    .trim()
    .min(2, "Currency code must be 2–10 characters")
    .max(10)
    .regex(/^[a-zA-Z]+$/, "Currency code must contain letters only")
    .transform((v) => v.toUpperCase()),
  name: z.string().trim().min(1, "Currency name is required").max(100),
  symbol: z.string().trim().min(1, "Symbol is required").max(10),
  rate_to_bdt: z.coerce.number().positive("Rate to BDT must be greater than 0"),
  is_default: z.boolean().optional().default(false),
  status: z.enum(["enable", "disable"]).optional().default("enable"),
});

export const updateCurrencySchema = createCurrencySchema.partial();

export const convertCurrencySchema = z.object({
  amount: z.coerce.number().min(0, "Amount cannot be negative"),
  from: z.string().trim().min(2).max(10).default("BDT").transform((v) => v.toUpperCase()),
  to: z.string().trim().min(2).max(10).transform((v) => v.toUpperCase()),
});

/* ---------------- Translations ---------------- */
export const upsertTranslationSchema = z.object({
  key: z.string().trim().min(1, "Translation key is required").max(255),
  values: z.record(z.string().trim().min(1).max(10), z.string()),
});

export const bulkTranslationsSchema = z.object({
  items: z.array(upsertTranslationSchema).min(1, "At least one translation item is required"),
});

/* ---------------- FAQs (Localized) ---------------- */
export const createFaqSchema = z.object({
  question: localizedStringSchema,
  answer: localizedStringSchema,
  category: z.string().trim().max(64).optional().default("general"),
  sort_order: z.coerce.number().int().min(0).optional().default(0),
  is_active: z.boolean().optional().default(true),
});

export const updateFaqSchema = z.object({
  question: localizedStringSchema.optional(),
  answer: localizedStringSchema.optional(),
  category: z.string().trim().max(64).optional(),
  sort_order: z.coerce.number().int().min(0).optional(),
  is_active: z.boolean().optional(),
});

export const listFaqQuerySchema = z.object({
  active_only: z
    .string()
    .optional()
    .transform((v) => v === "true"),
  category: z.string().trim().max(64).optional(),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
