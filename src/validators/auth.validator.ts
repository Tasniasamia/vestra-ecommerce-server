import type { NextFunction, Request, Response } from "express";
import { z, type AnyZodObject, type ZodTypeAny } from "zod";
import type { OtpPurpose } from "../types";

/**
 * Shared field-level Zod schemas for strict backend validation.
 */
export const nameFieldSchema = z
  .string({ required_error: "Full name is required" })
  .trim()
  .min(1, "Full name is required")
  .max(160, "Full name cannot exceed 160 characters");

export const emailFieldSchema = z
  .string({ required_error: "Email address is required" })
  .trim()
  .toLowerCase()
  .email("Please enter a valid email address")
  .max(255, "Email address is too long");

export const phoneFieldSchema = z
  .string()
  .trim()
  .refine(
    (val) => {
      if (!val) return true;
      if (!/^\+?[0-9\s\-()]+$/.test(val)) return false;
      const digits = val.replace(/\D/g, "");
      return digits.length >= 10 && digits.length <= 15;
    },
    { message: "Phone number must contain 10 to 15 valid digits (e.g. +8801712345678)" },
  )
  .transform((val) => (val === "" ? undefined : val));

export const strongPasswordFieldSchema = z
  .string({ required_error: "Password is required" })
  .min(8, "Password must be at least 8 characters")
  .max(128, "Password cannot exceed 128 characters")
  .regex(/[a-z]/, "Password must contain at least one lowercase letter")
  .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
  .regex(/\d/, "Password must contain at least one number");

export const otpFieldSchema = z
  .string({ required_error: "OTP is required" })
  .trim()
  .regex(/^\d{6}$/, "OTP must be a 6-digit numeric code");

export const otpPurposeInputSchema = z
  .enum(["register", "registration", "password_reset", "reset_password"])
  .transform((val): OtpPurpose => {
    if (val === "registration") return "register";
    if (val === "reset_password") return "password_reset";
    return val;
  });

export const uuidParamSchema = z.object({
  id: z.string().uuid("Invalid user ID format"),
});

export const registerBodySchema = z
  .object({
    full_name: nameFieldSchema.optional(),
    name: nameFieldSchema.optional(),
    email: emailFieldSchema,
    password: strongPasswordFieldSchema,
    confirm_password: z.string().optional(),
    phone: phoneFieldSchema.optional(),
    referral_code: z.string().trim().max(32).optional(),
  })
  .refine((data) => Boolean(data.full_name || data.name), {
    message: "Full name is required",
    path: ["full_name"],
  })
  .refine(
    (data) => data.confirm_password === undefined || data.password === data.confirm_password,
    {
      message: "Passwords do not match",
      path: ["confirm_password"],
    },
  )
  .transform((data) => ({
    full_name: (data.full_name ?? data.name)!,
    email: data.email,
    password: data.password,
    phone: data.phone,
    referral_code: data.referral_code?.trim() ? data.referral_code.trim() : undefined,
  }));

export const verifyOtpBodySchema = z
  .object({
    email: emailFieldSchema,
    otp: otpFieldSchema,
    purpose: otpPurposeInputSchema.optional(),
    reason: otpPurposeInputSchema.optional(),
  })
  .transform((data) => ({
    email: data.email,
    otp: data.otp,
    purpose: data.purpose ?? data.reason ?? ("register" as OtpPurpose),
  }));

export const resendOtpBodySchema = z
  .object({
    email: emailFieldSchema,
    purpose: otpPurposeInputSchema.optional(),
    reason: otpPurposeInputSchema.optional(),
  })
  .transform((data) => ({
    email: data.email,
    purpose: data.purpose ?? data.reason ?? ("register" as OtpPurpose),
  }));

export const loginBodySchema = z.object({
  email: emailFieldSchema,
  password: z.string({ required_error: "Password is required" }).min(1, "Password is required"),
});

export const refreshBodySchema = z.object({
  refreshToken: z
    .string({ required_error: "refreshToken is required" })
    .trim()
    .min(1, "refreshToken is required"),
});

export const forgotPasswordBodySchema = z.object({
  email: emailFieldSchema,
});

export const resetPasswordBodySchema = z
  .object({
    email: emailFieldSchema,
    otp: otpFieldSchema,
    new_password: strongPasswordFieldSchema,
    confirm_password: z.string().optional(),
  })
  .refine(
    (data) => data.confirm_password === undefined || data.new_password === data.confirm_password,
    {
      message: "Passwords do not match",
      path: ["confirm_password"],
    },
  );

export const updatePasswordBodySchema = z
  .object({
    old_password: z.string().min(1, "Current password is required").optional(),
    current_password: z.string().min(1, "Current password is required").optional(),
    new_password: strongPasswordFieldSchema,
    confirm_password: z.string().optional(),
  })
  .refine((data) => Boolean(data.old_password || data.current_password), {
    message: "Current password (old_password) is required",
    path: ["old_password"],
  })
  .refine(
    (data) => data.confirm_password === undefined || data.new_password === data.confirm_password,
    {
      message: "New passwords do not match",
      path: ["confirm_password"],
    },
  )
  .transform((data) => ({
    old_password: (data.old_password ?? data.current_password)!,
    new_password: data.new_password,
  }));

export const updateMeBodySchema = z
  .object({
    full_name: nameFieldSchema.optional(),
    name: nameFieldSchema.optional(),
    phone: phoneFieldSchema.nullable().optional(),
    avatar_url: z.string().trim().url("avatar_url must be a valid URL").nullable().optional(),
    address: z.string().trim().max(300).nullable().optional(),
    city: z.string().trim().max(120).nullable().optional(),
    state: z.string().trim().max(120).nullable().optional(),
    zip_code: z.string().trim().max(32).nullable().optional(),
    country: z.string().trim().max(120).nullable().optional(),
  })
  .transform((data) => ({
    fullName: data.full_name ?? data.name,
    phone: data.phone,
    avatarUrl: data.avatar_url,
    address: data.address,
    city: data.city,
    state: data.state,
    zipCode: data.zip_code,
    country: data.country,
  }));

export const updateMemberBodySchema = z
  .object({
    full_name: nameFieldSchema.optional(),
    name: nameFieldSchema.optional(),
    phone: phoneFieldSchema.nullable().optional(),
    avatar_url: z.string().trim().url("avatar_url must be a valid URL").nullable().optional(),
    role: z.enum(["customer", "employee", "admin"]).optional(),
    is_active: z.boolean().optional(),
    is_verified: z.boolean().optional(),
  })
  .transform((data) => ({
    fullName: data.full_name ?? data.name,
    phone: data.phone,
    avatarUrl: data.avatar_url,
    role: data.role,
    isActive: data.is_active,
    isVerified: data.is_verified,
  }));

const optionalBooleanQuery = z.preprocess(
  (v) => {
    if (v === undefined || v === null || v === "") return undefined;
    if (v === true || v === "true" || v === "1") return true;
    if (v === false || v === "false" || v === "0") return false;
    return v;
  },
  z.boolean().optional(),
);

export const listUsersQuerySchema = z.object({
  role: z.enum(["customer", "employee", "admin"]).optional(),
  search: z.string().trim().max(120).optional(),
  is_verified: optionalBooleanQuery,
  is_active: optionalBooleanQuery,
  sort_by: z
    .enum([
      "created_at",
      "updated_at",
      "full_name",
      "email",
      "role",
      "last_login_at",
      "is_active",
      "is_verified",
    ])
    .optional()
    .default("created_at"),
  sort_dir: z.enum(["asc", "desc"]).optional().default("desc"),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export type RegisterInput = z.infer<typeof registerBodySchema>;
export type VerifyOtpInput = z.infer<typeof verifyOtpBodySchema>;
export type ResendOtpInput = z.infer<typeof resendOtpBodySchema>;
export type LoginInput = z.infer<typeof loginBodySchema>;
export type RefreshInput = z.infer<typeof refreshBodySchema>;
export type ForgotPasswordInput = z.infer<typeof forgotPasswordBodySchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordBodySchema>;
export type UpdatePasswordInput = z.infer<typeof updatePasswordBodySchema>;
export type UpdateMeInput = z.infer<typeof updateMeBodySchema>;
export type UpdateMemberInput = z.infer<typeof updateMemberBodySchema>;
export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;

/**
 * Express middleware factory to validate req.body, req.params, and/or req.query via Zod
 * before the controller executes.
 */
export function validateRequest(schemas: {
  body?: ZodTypeAny;
  params?: AnyZodObject;
  query?: AnyZodObject;
}) {
  return (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (schemas.body) {
        req.body = schemas.body.parse(req.body);
      }
      if (schemas.params) {
        req.params = schemas.params.parse(req.params);
      }
      if (schemas.query) {
        // Express 5 req.query is a getter; validate and attach parsed values safely
        schemas.query.parse(req.query);
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}
