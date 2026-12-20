import { z } from "zod";

export const createPaymentCheckoutSchema = z
  .object({
    order_id: z.coerce.number().int().positive().optional(),
    order_number: z.string().trim().min(1).max(40).optional(),
    payment_method: z
      .string()
      .trim()
      .min(2)
      .max(32)
      .transform((v) => v.toLowerCase())
      .optional(),
  })
  .refine((data) => data.order_id !== undefined || data.order_number !== undefined, {
    message: "order_id or order_number is required",
    path: ["order_id"],
  });

export const listPaymentQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(160).optional().default(""),
  sort_by: z
    .enum([
      "created_at",
      "updated_at",
      "amount",
      "status",
      "payment_method",
      "paid_at",
      "transaction_id",
      "currency",
      "id",
      "p.created_at",
      "p.updated_at",
      "p.amount",
      "p.status",
      "p.payment_method",
      "p.paid_at",
      "p.transaction_id",
      "p.currency",
      "p.id",
    ])
    .optional()
    .default("created_at"),
  sort_dir: z.enum(["asc", "desc"]).optional().default("desc"),
  status: z.string().trim().max(20).optional(),
  payment_method: z.string().trim().max(32).optional(),
  currency: z.string().trim().max(10).optional(),
  order_id: z.coerce.number().int().positive().optional(),
  user_id: z.string().trim().max(64).optional(),
  min_amount: z.coerce.number().min(0).optional(),
  max_amount: z.coerce.number().min(0).optional(),
  from_date: z.string().trim().max(40).optional(),
  to_date: z.string().trim().max(40).optional(),
});

export const verifyStripeSessionQuerySchema = z.object({
  session_id: z.string().trim().min(1, "session_id is required"),
});

export const verifySSLCommerzQuerySchema = z.object({
  tran_id: z.string().trim().min(1, "tran_id is required"),
  status: z.string().trim().max(30).optional().default(""),
  val_id: z.string().trim().max(120).optional().default(""),
});

export const sslCommerzIpnSchema = z
  .object({
    tran_id: z.string().trim().min(1, "tran_id is required"),
    val_id: z.string().trim().optional().default(""),
    amount: z.union([z.string(), z.number()]).optional(),
    status: z.string().trim().optional().default(""),
    bank_tran_id: z.string().trim().optional().default(""),
    currency: z.string().trim().optional().default(""),
    card_type: z.string().trim().optional().default(""),
    value_a: z.string().trim().optional().default(""),
    value_b: z.string().trim().optional().default(""),
    value_c: z.string().trim().optional().default(""),
    value_d: z.string().trim().optional().default(""),
  })
  .passthrough()
  .transform((data) => ({
    ...data,
    amount: data.amount !== undefined ? String(data.amount) : "",
  }));

export type SslCommerzIpnInput = z.infer<typeof sslCommerzIpnSchema>;
