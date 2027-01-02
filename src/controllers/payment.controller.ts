import type { Request, Response } from "express";
import type { z } from "zod";
import { PaymentService, getRevenueOverview } from "../services/payment/payment.service";
import type { PaymentListFilters } from "../models/payment.model";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import { numericIdSchema } from "../validators/i18n.validator";
import {
  createPaymentCheckoutSchema,
  listPaymentQuerySchema,
  sslCommerzIpnSchema,
  verifySSLCommerzQuerySchema,
  verifyStripeSessionQuerySchema,
} from "../validators/payment.validator";

function toListFilters(
  query: z.infer<typeof listPaymentQuerySchema>,
  userId?: string,
): PaymentListFilters {
  return {
    userId,
    orderId: query.order_id,
    status: query.status,
    paymentMethod: query.payment_method,
    currency: query.currency,
    search: query.search,
    page: query.page,
    limit: query.limit,
    sortBy: query.sort_by,
    sortDir: query.sort_dir,
    minAmount: query.min_amount,
    maxAmount: query.max_amount,
    fromDate: query.from_date,
    toDate: query.to_date,
  };
}

export const PaymentController = {
  /** Create a gateway payment session for an existing order (post-order payment). */
  checkout: asyncHandler(async (req: Request, res: Response) => {
    const body = createPaymentCheckoutSchema.parse(req.body);
    const checkout = await PaymentService.createCheckout(
      req.user!.sub,
      {
        orderId: body.order_id,
        orderNumber: body.order_number,
        paymentMethod: body.payment_method,
      },
      req.user!.role === "admin",
    );

    return res.status(200).json({
      success: true,
      message: "Checkout session created",
      data: {
        payment: {
          ...checkout,
          mode: checkout.payment_method,
          redirect_url: checkout.checkout_url,
        },
      },
    });
  }),

  /** Stripe webhook — no auth; verified via Stripe-Signature when webhook secret is set. */
  stripeWebhook: asyncHandler(async (req: Request, res: Response) => {
    const payload = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {}));
    const signature = String(req.headers["stripe-signature"] ?? "");
    await PaymentService.handleStripeWebhook(payload, signature);
    return res.status(200).json({ received: true });
  }),

  /** SSLCommerz IPN — no auth; validated against SSLCommerz before marking success. */
  sslCommerzIpn: asyncHandler(async (req: Request, res: Response) => {
    const ipn = sslCommerzIpnSchema.parse(req.body ?? {});
    await PaymentService.handleSSLCommerzIpn(ipn);
    return res.status(200).type("text/plain").send("VALID");
  }),

  /** Verify a Stripe Checkout Session after redirect. */
  verifyStripeSession: asyncHandler(async (req: Request, res: Response) => {
    const { session_id } = verifyStripeSessionQuerySchema.parse(req.query);
    const payment = await PaymentService.verifyStripeSession(session_id);
    return res.status(200).json({
      success: true,
      message: "Payment verified",
      data: { payment },
    });
  }),

  /** Verify an SSLCommerz payment after redirect. */
  verifySslCommerzSession: asyncHandler(async (req: Request, res: Response) => {
    const query = verifySSLCommerzQuerySchema.parse(req.query);
    const payment = await PaymentService.verifySSLCommerzSession(
      query.tran_id,
      query.status,
      query.val_id,
    );
    return res.status(200).json({
      success: true,
      message: "Payment verified",
      data: { payment },
    });
  }),

  /** Logged-in user's payments (simple list). */
  myPayments: asyncHandler(async (req: Request, res: Response) => {
    const payments = await PaymentService.listByUser(req.user!.sub);
    return res.status(200).json({
      success: true,
      message: "Payments fetched",
      data: { payments },
    });
  }),

  /** Admin: dynamic monthly revenue overview (all available years, zero-filled months). */
  revenueOverview: asyncHandler(async (req: Request, res: Response) => {
    const year = typeof req.query.year === "string" ? req.query.year : undefined;
    const revenue = await getRevenueOverview(year);
    return res.status(200).json({
      success: true,
      message: "Revenue overview fetched",
      data: revenue,
    });
  }),

  /** Admin: all payments with pagination, search, filters + summary. */
  listAdmin: asyncHandler(async (req: Request, res: Response) => {
    const query = listPaymentQuerySchema.parse(req.query);
    const result = await PaymentService.listPayments(toListFilters(query, query.user_id));
    return res.status(200).json({
      success: true,
      message: "Payments fetched",
      data: result,
    });
  }),

  /** Logged-in user's payments with pagination, search, filters + summary. */
  listUser: asyncHandler(async (req: Request, res: Response) => {
    const query = listPaymentQuerySchema.parse(req.query);
    const result = await PaymentService.listPayments(toListFilters(query, req.user!.sub));
    return res.status(200).json({
      success: true,
      message: "Payments fetched",
      data: result,
    });
  }),

  getByTransactionId: asyncHandler(async (req: Request, res: Response) => {
    const transactionId = String(req.params.transaction_id ?? "").trim();
    if (!transactionId) throw new AppError("Invalid transaction id.", 400);
    const payment = await PaymentService.getByTransactionId(transactionId);
    if (payment.user_id !== req.user!.sub && req.user!.role !== "admin") {
      throw new AppError("Payment not found.", 404);
    }
    return res.status(200).json({
      success: true,
      message: "Payment fetched",
      data: { payment },
    });
  }),

  getById: asyncHandler(async (req: Request, res: Response) => {
    const { id } = numericIdSchema.parse(req.params);
    const payment = await PaymentService.getById(id);
    if (payment.user_id !== req.user!.sub && req.user!.role !== "admin") {
      throw new AppError("Payment not found.", 404);
    }
    return res.status(200).json({
      success: true,
      message: "Payment fetched",
      data: { payment },
    });
  }),
};
