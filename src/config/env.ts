import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  PORT: z.coerce.number().default(5000),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  CLIENT_URL: z.string().default("http://localhost:3000"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  JWT_ACCESS_SECRET: z.string().min(16, "JWT_ACCESS_SECRET must be at least 16 chars"),
  JWT_REFRESH_SECRET: z.string().min(16, "JWT_REFRESH_SECRET must be at least 16 chars"),
  JWT_ACCESS_EXPIRES_IN: z.string().default("15m"),
  JWT_REFRESH_EXPIRES_IN: z.string().default("7d"),
  OTP_EXPIRES_MINUTES: z.coerce.number().int().min(1).max(60).default(10),
  OTP_RESEND_COOLDOWN_SECONDS: z.coerce.number().int().min(10).max(600).default(120),
  SMTP_HOST: z.string().default("smtp.gmail.com"),
  SMTP_PORT: z.coerce.number().int().default(587),
  SMTP_SECURE: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  APP_USER: z.string().default(""),
  APP_PASSWORD: z.string().default(""),
  MAIL_FROM_NAME: z.string().default("VESTRA Atelier"),
  CLOUDINARY_CLOUD_NAME: z.string().default(""),
  CLOUDINARY_API_KEY: z.string().default(""),
  CLOUDINARY_API_SECRET: z.string().default(""),
  AI_VISION_PROVIDER: z.enum(["none", "gemini", "openai"]).default("gemini"),
  AI_VISION_MODEL: z.string().default("gemini-flash-lite-latest"),
  AI_IMAGE_EDIT_PROVIDER: z.enum(["none", "gemini", "openai"]).default("gemini"),
  AI_IMAGE_EDIT_MODEL: z.string().default("gemini-3.1-flash-image"),
  AI_TRYON_PROVIDER: z.enum(["none", "gemini", "openai"]).default("gemini"),
  AI_TRYON_MODEL: z.string().default("gemini-3.1-flash-image"),
  GEMINI_API_KEY: z.string().default(""),
  OPENAI_API_KEY: z.string().default(""),
  HRM_SHIFT_TOKEN_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(72),
  HRM_PAYOUT_TOKEN_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(72),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment variables:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
