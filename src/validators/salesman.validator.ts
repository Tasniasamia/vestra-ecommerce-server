import { z } from "zod";
import {
  emailFieldSchema,
  nameFieldSchema,
  phoneFieldSchema,
  strongPasswordFieldSchema,
} from "./auth.validator";

const dateString = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD");

const isoTimestamp = z
  .string()
  .trim()
  .refine((value) => !Number.isNaN(new Date(value).getTime()), "Must be a valid ISO date-time");

const booleanQuery = z.preprocess((value) => {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes"].includes(v)) return true;
  if (["0", "false", "no"].includes(v)) return false;
  return undefined;
}, z.boolean().optional());

export const salesmanIdParamSchema = z.object({
  id: z.string().uuid("Invalid salesman ID format"),
});

export const employeeIdParamSchema = z.object({
  employeeId: z.string().uuid("Invalid employee ID format"),
});

export const followupIdParamSchema = z.object({
  id: z.coerce.number().int().positive("Invalid follow-up ID"),
});

export const periodQuerySchema = z.object({
  from: dateString.optional(),
  to: dateString.optional(),
});

export const listSalesmenQuerySchema = z.object({
  from: dateString.optional(),
  to: dateString.optional(),
  search: z.string().trim().max(160).optional(),
});

export const listFollowupsQuerySchema = z.object({
  status: z.enum(["pending", "completed"]).optional(),
  overdue: booleanQuery,
  customer_id: z.string().trim().uuid().optional(),
  salesman_id: z.string().trim().uuid().optional(),
  search: z.string().trim().max(160).optional(),
  from: dateString.optional(),
  to: dateString.optional(),
});

export const listCustomersQuerySchema = z.object({
  search: z.string().trim().max(160).optional(),
  from: dateString.optional(),
  to: dateString.optional(),
  salesman_id: z.string().trim().uuid().optional(),
});

export const createFollowupBodySchema = z.object({
  customer_user_id: z.string().trim().uuid("A valid customer is required"),
  order_id: z.coerce.number().int().positive().optional().nullable(),
  note: z.string().trim().max(4000).optional().default(""),
  follow_up_at: isoTimestamp,
  next_follow_up_at: isoTimestamp.optional().nullable(),
  status: z.enum(["pending"]).optional(),
  salesman_employee_id: z.string().trim().uuid().optional(),
});

export const updateFollowupBodySchema = z.object({
  note: z.string().trim().max(4000).optional(),
  follow_up_at: isoTimestamp.optional(),
  next_follow_up_at: isoTimestamp.optional().nullable(),
  status: z.enum(["pending", "completed"]).optional(),
  outcome: z.string().trim().max(4000).optional().nullable(),
});

export const assistedRegisterBodySchema = z.object({
  full_name: nameFieldSchema,
  email: emailFieldSchema,
  password: strongPasswordFieldSchema,
  phone: phoneFieldSchema.optional(),
});

export const performanceSettingsBodySchema = z.object({
  onboarding_weight: z.coerce.number().min(0).max(1),
  confirmation_weight: z.coerce.number().min(0).max(1),
  followup_weight: z.coerce.number().min(0).max(1),
  attendance_weight: z.coerce.number().min(0).max(1),
  onboarding_target: z.coerce.number().int().min(1).max(10000),
});
