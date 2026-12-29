import { z } from "zod";

const ORDER_STATUSES = ["pending", "confirmed", "shipped", "delivered", "cancelled"] as const;

/**
 * Accept the canonical order lifecycle (pending / confirmed / shipped / delivered / cancelled)
 * and gracefully map legacy aliases sent by older clients or bookmarked URLs.
 */
const orderStatusQuerySchema = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const v = value.trim().toLowerCase();
  if (!v) return undefined;
  if (
    v === "pending" ||
    v === "placed" ||
    v === "awaiting_payment" ||
    v === "paid" ||
    v === "processing"
  ) {
    return "pending";
  }
  if (v === "confirmed") return "confirmed";
  if (v === "shipped" || v === "out_for_delivery") return "shipped";
  if (v === "delivered" || v === "completed") return "delivered";
  if (v === "cancelled" || v === "canceled" || v === "cancel" || v === "failed") {
    return "cancelled";
  }
  return v;
}, z.enum(ORDER_STATUSES).optional());

const paymentStatusQuerySchema = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const v = value.trim().toLowerCase();
  if (!v) return undefined;
  if (v === "pending" || v === "unpaid" || v === "awaiting_payment") return "pending";
  if (v === "success" || v === "paid" || v === "completed") return "success";
  if (v === "failed") return "failed";
  if (v === "cancelled" || v === "canceled" || v === "cancel") return "cancelled";
  return v;
}, z.enum(["pending", "success", "failed", "cancelled"]).optional());

const booleanQuery = z.preprocess((value) => {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes"].includes(v)) return true;
  if (["0", "false", "no"].includes(v)) return false;
  return undefined;
}, z.boolean().optional());

export const listOrderQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(160).optional().default(""),
  status: orderStatusQuerySchema,
  payment_status: paymentStatusQuerySchema,
  payment_method: z.string().trim().max(32).optional(),
  user_id: z.string().trim().max(64).optional(),
  salesman_id: z.string().trim().uuid().optional(),
  unassigned: booleanQuery,
  include_items: booleanQuery,
  from_date: z.string().trim().max(40).optional(),
  to_date: z.string().trim().max(40).optional(),
  sort_by: z
    .enum([
      "created_at",
      "updated_at",
      "paid_at",
      "confirmed_at",
      "assigned_at",
      "total",
      "status",
      "payment_status",
      "order_number",
      "customer_name",
    ])
    .optional()
    .default("created_at"),
  sort_dir: z.enum(["asc", "desc"]).optional().default("desc"),
});

export const updateOrderStatusSchema = z.object({
  status: z.preprocess((value) => {
    if (typeof value !== "string") return value;
    const v = value.trim().toLowerCase();
    return v === "completed" ? "delivered" : v;
  }, z.enum(["shipped", "delivered", "cancelled"])),
  note: z.string().trim().max(500).optional().default(""),
});

export const confirmOrderSchema = z.object({
  note: z.string().trim().max(500).optional().default(""),
});

export const assignOrderSchema = z.object({
  salesman_employee_id: z.string().trim().uuid().nullable(),
  note: z.string().trim().max(500).optional().default(""),
});

export type ListOrderQuery = z.infer<typeof listOrderQuerySchema>;
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;
export type ConfirmOrderInput = z.infer<typeof confirmOrderSchema>;
export type AssignOrderInput = z.infer<typeof assignOrderSchema>;
