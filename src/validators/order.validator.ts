import { z } from "zod";

export const listOrderQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(160).optional().default(""),
  status: z
    .enum([
      "pending",
      "awaiting_payment",
      "paid",
      "failed",
      "cancelled",
      "shipped",
      "completed",
    ])
    .optional(),
  payment_status: z.enum(["pending", "success", "failed", "cancelled"]).optional(),
  payment_method: z.string().trim().max(32).optional(),
  user_id: z.string().trim().max(64).optional(),
  from_date: z.string().trim().max(40).optional(),
  to_date: z.string().trim().max(40).optional(),
  sort_by: z
    .enum([
      "created_at",
      "updated_at",
      "paid_at",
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
  status: z.enum(["shipped", "completed", "cancelled"]),
  note: z.string().trim().max(500).optional().default(""),
});

export type ListOrderQuery = z.infer<typeof listOrderQuerySchema>;
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;
