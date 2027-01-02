import crypto from "crypto";
import type Stripe from "stripe";
import { env } from "../../config/env";
import { CartModel } from "../../models/cart.model";
import { CurrencyModel } from "../../models/currency.model";
import { OrderModel, type OrderRecord } from "../../models/order.model";
import {
  PaymentModel,
  toPaymentResponse,
  type PaymentAmountRow,
  type PaymentListFilters,
  type PaymentRecord,
  type PaymentResponse,
  type PaymentStatus,
} from "../../models/payment.model";
import { PaymentMethodModel, type PaymentMethodRecord } from "../../models/payment-method.model";
import {
  SiteSettingsModel,
  type SiteSettingsRecord,
} from "../../models/site-settings.model";
import { AppError } from "../../utils/AppError";
import { decryptCredentials } from "../../utils/secret-crypto";
import { HrmPayrollService } from "../hrm/payroll.service";
import {
  initiateSSLCommerz,
  querySSLCommerzByTranId,
  validateSSLCommerzPayment,
} from "./sslcommerz.client";
import {
  constructStripeEvent,
  createStripeCheckoutSession,
  retrieveStripeCheckoutSession,
} from "./stripe.client";

type CredMap = Record<string, string>;

export interface CheckoutInput {
  orderId?: number;
  orderNumber?: string;
  paymentMethod?: string;
}

export interface CheckoutResponse {
  payment_id: number;
  order_id: number;
  order_number: string;
  amount: number;
  currency: string;
  reason: string;
  payment_method: string;
  transaction_id: string;
  checkout_url: string;
  session_id: string;
  status: PaymentStatus;
  created_at: string;
}

export interface PaymentSummary {
  /** Billed income = received + receivable (paid + unpaid orders). */
  total_income: number;
  /** Successfully settled payments. */
  total_received: number;
  /** Pending / unpaid amount, including COD orders awaiting delivery. */
  account_receivable: number;
  failed_amount: number;
  cancelled_amount: number;
  total_payments: number;
  success_count: number;
  pending_count: number;
  failed_count: number;
  cancelled_count: number;
  /** Legacy aliases kept for older clients. */
  pending: number;
  paid: number;
  total: number;
  currency: string;
}

export interface PaymentListResult {
  payments: PaymentResponse[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  summary: PaymentSummary;
}

export interface SSLCommerzIpnPayload {
  tran_id: string;
  val_id?: string;
  amount?: string;
  status?: string;
  bank_tran_id?: string;
  currency?: string;
  card_type?: string;
  value_a?: string;
  value_b?: string;
  value_c?: string;
  value_d?: string;
  [key: string]: unknown;
}

const SUPPORTED_ONLINE_METHODS = new Set(["stripe", "sslcommerz"]);

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function generateTransactionId(): string {
  return `TXN_${crypto.randomUUID().replace(/-/g, "")}`;
}

function pick(creds: CredMap, keys: string[]): string {
  for (const key of keys) {
    const value = creds[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

async function loadCredentials(
  code: string,
  method?: PaymentMethodRecord | null,
): Promise<{
  method: PaymentMethodRecord | null;
  creds: CredMap;
  settings: SiteSettingsRecord | null;
}> {
  const pm = method ?? (await PaymentMethodModel.findByCode(code));
  const creds = pm ? decryptCredentials(pm.credentials) : {};
  let settings: SiteSettingsRecord | null = null;
  try {
    settings = await SiteSettingsModel.getOrCreate();
  } catch {
    settings = null;
  }
  return { method: pm, creds, settings };
}

function resolveStripeConfig(creds: CredMap, settings: SiteSettingsRecord | null) {
  const secretKey =
    (process.env.STRIPE_SECRET_KEY ?? "").trim() ||
    pick(creds, ["stripe_secret_key", "secret_key", "secretKey"]) ||
    settings?.stripe_secret_key ||
    "";
  const webhookSecret =
    (process.env.STRIPE_WEBHOOK_SECRET ?? "").trim() ||
    pick(creds, ["stripe_webhook_secret", "webhook_secret", "webhookSecret"]) ||
    settings?.stripe_webhook_secret ||
    "";
  const fallbackClientUrl =
    env.CLIENT_URL.split(",")[0]?.trim() || "http://localhost:3000";
  const clientSideUrl = trimTrailingSlash(
    pick(creds, ["client_side_url", "clientSideUrl"]) ||
      settings?.client_side_url ||
      fallbackClientUrl,
  );
  const successUrl =
    pick(creds, ["stripe_success_url", "success_url", "successUrl"]) ||
    settings?.stripe_success_url ||
    (clientSideUrl ? `${clientSideUrl}/payment/success` : "");
  const cancelUrl =
    pick(creds, ["stripe_cancel_url", "cancel_url", "cancelUrl"]) ||
    settings?.stripe_cancel_url ||
    (clientSideUrl ? `${clientSideUrl}/payment/cancel` : "");
  return { secretKey, webhookSecret, clientSideUrl, successUrl, cancelUrl };
}

function resolveSSLConfig(creds: CredMap, settings: SiteSettingsRecord | null) {
  const storeId =
    pick(creds, ["sslcommerz_store_id", "store_id", "storeId", "sslcommerz_storeId"]) ||
    settings?.sslcommerze_store_id ||
    "";
  const storePassword =
    pick(creds, [
      "sslcommerz_store_password",
      "store_passwd",
      "store_password",
      "storePasswd",
      "password",
    ]) ||
    settings?.sslcommerze_store_password ||
    "";
  const fallbackClientUrl =
    env.CLIENT_URL.split(",")[0]?.trim() || "http://localhost:3000";
  const clientSideUrl = trimTrailingSlash(
    pick(creds, ["client_side_url", "clientSideUrl"]) ||
      settings?.client_side_url ||
      fallbackClientUrl,
  );
  const successUrl =
    pick(creds, ["sslcommerz_success_url", "success_url"]) ||
    settings?.sslcommerze_success_url ||
    (clientSideUrl ? `${clientSideUrl}/payment/success` : "");
  const failUrl =
    pick(creds, ["sslcommerz_failed_url", "sslcommerz_fail_url", "failed_url", "fail_url"]) ||
    settings?.sslcommerze_failed_url ||
    (clientSideUrl ? `${clientSideUrl}/payment/failed` : "");
  const cancelUrl =
    pick(creds, ["sslcommerz_cancel_url", "cancel_url"]) ||
    settings?.sslcommerze_cancel_url ||
    (clientSideUrl ? `${clientSideUrl}/payment/cancel` : "");
  const serverSideUrl = trimTrailingSlash(
    pick(creds, ["server_side_url", "api_base_url"]) ||
      settings?.server_side_url ||
      clientSideUrl,
  );
  const ipnUrl =
    pick(creds, ["sslcommerz_ipn_url", "ipn_url"]) ||
    (serverSideUrl ? `${serverSideUrl}/api/v1/payments/webhook/sslcommerz` : "");
  const sandboxRaw = pick(creds, ["sslcommerz_sandbox", "sandbox"]).toLowerCase();
  const mode = pick(creds, ["sslcommerz_mode", "mode"]).toLowerCase();
  const isSandbox = sandboxRaw !== "false" && mode !== "live";
  return {
    storeId,
    storePassword,
    isSandbox,
    clientSideUrl,
    successUrl,
    failUrl,
    cancelUrl,
    ipnUrl,
  };
}

async function convertAmount(amount: number, fromCode: string, toCode: string): Promise<number> {
  const from = fromCode.trim().toUpperCase();
  const to = toCode.trim().toUpperCase();
  if (from === to) return round2(amount);
  const fromCurrency = await CurrencyModel.findByCode(from);
  const toCurrency = await CurrencyModel.findByCode(to);
  if (!fromCurrency || !toCurrency) {
    throw new AppError(`Currency conversion not available: ${from} -> ${to}`, 400);
  }
  const amountInBdt = amount * fromCurrency.rate_to_bdt;
  return round2(amountInBdt / toCurrency.rate_to_bdt);
}

function appendQueryParam(url: string, key: string, value: string): string {
  if (url.includes(`${key}=`)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(value)}`;
}

function buildCheckoutResponse(
  order: OrderRecord,
  payment: PaymentRecord,
  amount: number,
  currency: string,
  methodCode: string,
  checkoutUrl: string,
  sessionId: string,
): CheckoutResponse {
  return {
    payment_id: payment.id,
    order_id: order.id,
    order_number: order.order_number,
    amount,
    currency,
    reason: payment.reason,
    payment_method: methodCode,
    transaction_id: payment.transaction_id,
    checkout_url: checkoutUrl,
    session_id: sessionId,
    status: payment.status,
    created_at: payment.created_at,
  };
}

async function markAttemptFailed(paymentId: number, err: unknown): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  try {
    await PaymentModel.update(paymentId, {
      status: "failed",
      gatewayResponse: JSON.stringify({ error: message }),
    });
  } catch (updateErr) {
    console.error("Failed to mark payment attempt failed:", updateErr);
  }
}

async function buildPaymentSummary(rows: PaymentAmountRow[]): Promise<PaymentSummary> {
  const currencies = await CurrencyModel.list();
  const byCode = new Map(currencies.map((c) => [c.code.toUpperCase(), c]));
  const defaultCurrency = currencies.find((c) => c.is_default) ?? currencies[0];
  const defaultCode = (defaultCurrency?.code ?? "BDT").toUpperCase();
  const defaultRate = defaultCurrency?.rate_to_bdt || 1;

  let pending = 0;
  let received = 0;
  let failed = 0;
  let cancelled = 0;
  let pendingCount = 0;
  let successCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;

  for (const row of rows) {
    const status = String(row.status || "").toLowerCase().trim();
    let amount = Number(row.total || 0);
    const code = String(row.currency || defaultCode).toUpperCase();
    if (code !== defaultCode) {
      const currency = byCode.get(code);
      if (currency) {
        amount = (amount * currency.rate_to_bdt) / defaultRate;
      }
    }
    const count = Math.max(0, Number(row.count || 0));

    if (status === "pending") {
      pending += amount;
      pendingCount += count;
    } else if (status === "success") {
      received += amount;
      successCount += count;
    } else if (status === "failed") {
      failed += amount;
      failedCount += count;
    } else if (status === "cancelled") {
      cancelled += amount;
      cancelledCount += count;
    }
  }

  const totalIncome = round2(received + pending);
  const totalReceived = round2(received);
  const receivable = round2(pending);
  return {
    total_income: totalIncome,
    total_received: totalReceived,
    account_receivable: receivable,
    failed_amount: round2(failed),
    cancelled_amount: round2(cancelled),
    total_payments: successCount + pendingCount + failedCount + cancelledCount,
    success_count: successCount,
    pending_count: pendingCount,
    failed_count: failedCount,
    cancelled_count: cancelledCount,
    pending: receivable,
    paid: totalReceived,
    total: totalIncome,
    currency: defaultCode,
  };
}

async function markSuccessByTransactionId(
  transactionId: string,
  rawResponse?: string,
): Promise<PaymentRecord> {
  const payment = await PaymentModel.findByTransactionId(transactionId);
  if (!payment) throw new AppError("Payment not found.", 404);

  if (payment.status === "success") {
    const order = await OrderModel.findById(payment.order_id);
    if (order && order.payment_status !== "success") {
      await OrderModel.markPaid(payment.order_id, {
        transactionId: payment.transaction_id,
        gatewaySessionId: payment.gateway_session_id || undefined,
      });
    }
    return payment;
  }

  await PaymentModel.update(payment.id, {
    status: "success",
    paidAt: new Date().toISOString(),
    ...(rawResponse ? { gatewayResponse: rawResponse } : {}),
  });

  const order = await OrderModel.findById(payment.order_id);
  if (order && order.payment_status !== "success") {
    await OrderModel.markPaid(payment.order_id, {
      transactionId: payment.transaction_id,
      gatewaySessionId: payment.gateway_session_id || undefined,
    });
  }

  try {
    await CartModel.clear(payment.user_id);
  } catch (err) {
    console.error("Failed to clear cart after payment success:", err);
  }

  return (await PaymentModel.findById(payment.id)) ?? payment;
}

async function markFailedByTransactionId(
  transactionId: string,
  status: "failed" | "cancelled",
  rawResponse?: string,
): Promise<PaymentRecord> {
  const payment = await PaymentModel.findByTransactionId(transactionId);
  if (!payment) throw new AppError("Payment not found.", 404);
  if (payment.status === "success") return payment;

  await PaymentModel.update(payment.id, {
    status,
    ...(rawResponse ? { gatewayResponse: rawResponse } : {}),
  });

  const order = await OrderModel.findById(payment.order_id);
  if (order && order.payment_status !== "success") {
    if (status === "cancelled") {
      await OrderModel.markCancelled(order.id);
    } else {
      await OrderModel.markFailed(order.id);
    }
  }

  return (await PaymentModel.findById(payment.id)) ?? payment;
}

function stripeMetaTranId(meta: Stripe.Metadata | null | undefined): string {
  if (!meta) return "";
  return meta.transaction_id || "";
}

async function handleStripeSessionSuccess(session: Stripe.Checkout.Session): Promise<void> {
  let tranId = session.client_reference_id || session.metadata?.transaction_id || "";
  if (!tranId && session.id) {
    const payment = await PaymentModel.findBySessionId(session.id);
    if (payment) tranId = payment.transaction_id;
  }
  if (!tranId) return;
  await markSuccessByTransactionId(tranId);
}

async function handleStripeSessionFail(
  session: Stripe.Checkout.Session,
  status: "failed" | "cancelled",
): Promise<void> {
  let tranId = session.client_reference_id || session.metadata?.transaction_id || "";
  if (!tranId && session.id) {
    const payment = await PaymentModel.findBySessionId(session.id);
    if (payment) tranId = payment.transaction_id;
  }
  if (!tranId) return;
  await markFailedByTransactionId(tranId, status);
}

export async function getRevenueOverview(yearInput?: string | number) {
  const rows = await PaymentModel.revenueByMonth();
  const currencies = await CurrencyModel.list();
  const byCode = new Map(currencies.map((c) => [c.code.toUpperCase(), c]));
  const defaultCurrency = currencies.find((c) => c.is_default) ?? currencies[0];
  const defaultCode = (defaultCurrency?.code ?? "BDT").toUpperCase();
  const defaultRate = Number(defaultCurrency?.rate_to_bdt) || 1;

  const dhakaNow = new Date(Date.now() + 6 * 60 * 60 * 1000);
  const currentYear = Number(dhakaNow.toISOString().slice(0, 4));
  const dataYears = Array.from(
    new Set(rows.map((r) => Number(r.year)).filter((y) => Number.isInteger(y) && y > 0)),
  ).sort((a, b) => b - a);
  const years = dataYears.length > 0 ? dataYears : [currentYear];

  let year = dataYears[0] ?? currentYear;
  if (yearInput !== undefined && yearInput !== null && String(yearInput).trim() !== "") {
    const parsed = Number(yearInput);
    if (!Number.isInteger(parsed) || parsed < 1900 || parsed > 2200) {
      throw new AppError("Invalid year.", 400);
    }
    year = parsed;
  }

  const labels = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const months = labels.map((label, index) => ({
    month: index + 1,
    label,
    revenue: 0,
  }));
  let total = 0;

  for (const row of rows) {
    if (Number(row.year) !== year) continue;
    let amount = Number(row.total || 0);
    const code = String(row.currency || defaultCode).toUpperCase();
    if (code !== defaultCode) {
      const currency = byCode.get(code);
      if (currency && Number(currency.rate_to_bdt) > 0 && defaultRate > 0) {
        amount = (amount * Number(currency.rate_to_bdt)) / defaultRate;
      }
    }
    const index = Number(row.month) - 1;
    if (index >= 0 && index < 12) {
      months[index].revenue = round2(months[index].revenue + amount);
      total += amount;
    }
  }

  return {
    years,
    year,
    months,
    total: round2(total),
    currency: defaultCode,
  };
}

export const PaymentService = {
  /** Create (or return) the pending Cash on Delivery payment record for an order. */
  async recordCodPayment(order: OrderRecord): Promise<PaymentRecord> {
    const existing = await PaymentModel.findByOrderId(order.id);
    if (existing && String(existing.payment_method || "").toLowerCase() === "cod") {
      return existing;
    }
    const transactionId = `COD-${order.order_number}`;
    const byTxn = await PaymentModel.findByTransactionId(transactionId);
    if (byTxn) return byTxn;

    const paymentStatus = String(order.payment_status || "").toLowerCase();
    const status: PaymentStatus =
      paymentStatus === "success"
        ? "success"
        : paymentStatus === "failed"
          ? "failed"
          : paymentStatus === "cancelled"
            ? "cancelled"
            : "pending";

    return PaymentModel.create({
      orderId: order.id,
      userId: order.user_id,
      amount: Number(order.total),
      currency: order.currency || "USD",
      reason: `Order ${order.order_number}`,
      paymentMethod: "cod",
      status,
      transactionId,
      gatewayResponse: "",
    });
  },

  /**
   * Keep the payment record aligned with the order lifecycle:
   * - COD: pending until delivered → success; cancelled orders → cancelled.
   * - Online: an unpaid order cancelled by an admin also closes its pending attempt.
   */
  async syncOrderPayment(order: OrderRecord): Promise<void> {
    const method = String(order.payment_method_code || "").trim().toLowerCase();
    if (method === "cod") {
      const desiredStatus: PaymentStatus =
        order.payment_status === "success"
          ? "success"
          : order.payment_status === "failed"
            ? "failed"
            : order.payment_status === "cancelled"
              ? "cancelled"
              : "pending";
      const existing = await PaymentModel.findByOrderId(order.id);
      const codPayment =
        existing && String(existing.payment_method || "").toLowerCase() === "cod"
          ? existing
          : await this.recordCodPayment(order);
      await PaymentModel.update(codPayment.id, {
        status: desiredStatus,
        paidAt: desiredStatus === "success" ? (order.paid_at ?? new Date().toISOString()) : null,
      });
      return;
    }

    if (order.payment_status === "success") {
      const existing = await PaymentModel.findByOrderId(order.id);
      if (existing) {
        if (existing.status !== "success") {
          await PaymentModel.update(existing.id, {
            status: "success",
            paidAt: order.paid_at ?? new Date().toISOString(),
          });
        }
        return;
      }
      const method =
        String(order.payment_method_code || "manual").trim().toLowerCase() || "manual";
      const transactionId =
        String(order.transaction_id || "").trim() || `TXN-${order.order_number}`;
      const already = await PaymentModel.findByTransactionId(transactionId);
      if (already) {
        if (already.status !== "success") {
          await PaymentModel.update(already.id, {
            status: "success",
            paidAt: order.paid_at ?? new Date().toISOString(),
          });
        }
        return;
      }
      const created = await PaymentModel.create({
        orderId: order.id,
        userId: order.user_id,
        amount: Number(order.total),
        currency: order.currency || "USD",
        reason: `Order ${order.order_number}`,
        paymentMethod: method,
        status: "success",
        transactionId,
      });
      await PaymentModel.update(created.id, {
        status: "success",
        paidAt: order.paid_at ?? new Date().toISOString(),
      });
      return;
    }

    if (order.payment_status === "cancelled") {
      const existing = await PaymentModel.findByOrderId(order.id);
      if (existing && existing.status === "pending") {
        await PaymentModel.update(existing.id, { status: "cancelled" });
      }
    }
  },

  /** Record a failed attempt when the gateway session could not even be created. */
  async recordFailedAttempt(
    order: OrderRecord,
    methodCode: string | undefined,
    errorMessage: string,
  ): Promise<void> {
    const existing = await PaymentModel.findByOrderId(order.id);
    if (existing) return;
    const transactionId = `FAILED-${order.order_number}`;
    const already = await PaymentModel.findByTransactionId(transactionId);
    if (already) return;
    const paymentMethod =
      (methodCode || order.payment_method_code || "manual").trim().toLowerCase() || "manual";
    await PaymentModel.create({
      orderId: order.id,
      userId: order.user_id,
      amount: Number(order.total),
      currency: order.currency || "USD",
      reason: `Order ${order.order_number}`,
      paymentMethod,
      status: "failed",
      transactionId,
      gatewayResponse: JSON.stringify({ error: errorMessage }),
    });
  },

  /**
   * Create a payment attempt + gateway checkout session for an existing order.
   * Used by POST /payments/checkout and by POST /orders/checkout for online methods.
   */
  async createCheckout(
    userId: string,
    input: CheckoutInput,
    isAdmin = false,
  ): Promise<CheckoutResponse> {
    let order: OrderRecord | null = null;
    if (input.orderId !== undefined) {
      order = await OrderModel.findById(input.orderId, true);
    } else if (input.orderNumber) {
      order = await OrderModel.findByOrderNumber(input.orderNumber);
    }
    if (!order) throw new AppError("Order not found.", 404);
    if (order.user_id !== userId && !isAdmin) throw new AppError("Order not found.", 404);

    if (order.payment_status === "success") {
      throw new AppError("Order is already paid.", 400);
    }
    if (order.status === "cancelled") {
      throw new AppError("Order is cancelled.", 400);
    }
    if (order.status === "shipped" || order.status === "delivered") {
      throw new AppError("This order can no longer be paid online.", 400);
    }

    const methodCode = (input.paymentMethod || order.payment_method_code || "")
      .trim()
      .toLowerCase();
    if (!methodCode) throw new AppError("Payment method is required.", 400);
    if (methodCode === "cod") {
      throw new AppError("Cash on Delivery orders do not require online payment.", 400);
    }
    if (!SUPPORTED_ONLINE_METHODS.has(methodCode)) {
      throw new AppError(`Payment gateway '${methodCode}' is not supported.`, 400);
    }

    const method = await PaymentMethodModel.findByCode(methodCode);
    if (!method || !method.enable) {
      throw new AppError("Selected payment gateway is not enabled.", 400);
    }
    const methodId = Number(method.id);

    if (
      String(order.payment_method_code || "").toLowerCase() !== methodCode ||
      order.payment_method_id !== methodId
    ) {
      await OrderModel.setPaymentMethod(order.id, methodCode, methodId);
    }

    const orderAmount = Number(order.total);
    if (!Number.isFinite(orderAmount) || orderAmount <= 0) {
      throw new AppError("Order total must be greater than zero.", 400);
    }
    const orderCurrency = (order.currency || "USD").trim().toUpperCase();
    const reason = `Order ${order.order_number}`;
    const transactionId = generateTransactionId();
    const loaded = await loadCredentials(methodCode, method);

    if (methodCode === "stripe") {
      const cfg = resolveStripeConfig(loaded.creds, loaded.settings);
      if (!cfg.secretKey) throw new AppError("Stripe secret key is not configured.", 400);
      if (!cfg.successUrl || !cfg.cancelUrl) {
        throw new AppError("Stripe success/cancel URLs are not configured.", 400);
      }

      const successUrl =
        cfg.successUrl.includes("{CHECKOUT_SESSION_ID}") || cfg.successUrl.includes("session_id=")
          ? cfg.successUrl
          : `${cfg.successUrl}${cfg.successUrl.includes("?") ? "&" : "?"}session_id={CHECKOUT_SESSION_ID}`;

      const payment = await PaymentModel.create({
        orderId: order.id,
        userId: order.user_id,
        amount: orderAmount,
        currency: orderCurrency,
        reason,
        paymentMethod: methodCode,
        status: "pending",
        transactionId,
      });

      try {
        const session = await createStripeCheckoutSession(cfg.secretKey, {
          amount: orderAmount,
          currency: orderCurrency,
          productName: reason,
          successUrl,
          cancelUrl: cfg.cancelUrl,
          clientRef: transactionId,
          customerEmail: order.customer_email || undefined,
          metadata: {
            payment_id: String(payment.id),
            order_id: String(order.id),
            order_number: order.order_number,
            transaction_id: transactionId,
          },
        });
        if (!session.url) {
          throw new Error("Stripe did not return a checkout URL.");
        }
        await PaymentModel.update(payment.id, {
          gatewaySessionId: session.id,
          checkoutUrl: session.url,
        });
        await OrderModel.setCheckoutUrl(order.id, session.url, session.id);
        return buildCheckoutResponse(
          order,
          payment,
          orderAmount,
          orderCurrency,
          methodCode,
          session.url,
          session.id,
        );
      } catch (err) {
        await markAttemptFailed(payment.id, err);
        try {
          await OrderModel.markFailed(order.id);
        } catch (markErr) {
          console.error("Failed to mark order failed after Stripe error:", markErr);
        }
        if (err instanceof AppError) throw err;
        const message = err instanceof Error ? err.message : "Unknown Stripe error";
        throw new AppError(`Stripe checkout failed: ${message}`, 502);
      }
    }

    // SSLCommerz — gateway requires BDT.
    const cfg = resolveSSLConfig(loaded.creds, loaded.settings);
    if (!cfg.storeId || !cfg.storePassword) {
      throw new AppError("SSLCommerz store credentials are not configured.", 400);
    }
    if (!cfg.successUrl || !cfg.failUrl || !cfg.cancelUrl) {
      throw new AppError("SSLCommerz redirect URLs are not configured.", 400);
    }

    let payAmount = orderAmount;
    let payCurrency = orderCurrency;
    if (orderCurrency !== "BDT") {
      payAmount = await convertAmount(orderAmount, orderCurrency, "BDT");
      payCurrency = "BDT";
    }

    const successUrl = appendQueryParam(cfg.successUrl, "tran_id", transactionId);
    const failUrl = appendQueryParam(cfg.failUrl, "tran_id", transactionId);
    const cancelUrl = appendQueryParam(cfg.cancelUrl, "tran_id", transactionId);

    const payment = await PaymentModel.create({
      orderId: order.id,
      userId: order.user_id,
      amount: payAmount,
      currency: payCurrency,
      reason,
      paymentMethod: methodCode,
      status: "pending",
      transactionId,
    });

    try {
      const numOfItem = order.items?.reduce((sum, item) => sum + Number(item.quantity || 0), 0) || 1;
      const initRes = await initiateSSLCommerz({
        storeId: cfg.storeId,
        storePassword: cfg.storePassword,
        isSandbox: cfg.isSandbox,
        totalAmount: payAmount.toFixed(2),
        currency: payCurrency,
        tranId: transactionId,
        successUrl,
        failUrl,
        cancelUrl,
        ipnUrl: cfg.ipnUrl,
        cusName: order.customer_name || "Customer",
        cusEmail: order.customer_email || "customer@example.com",
        cusPhone: order.customer_phone || "00000000000",
        cusAdd1: order.shipping_address || "N/A",
        cusCity: order.shipping_city || "N/A",
        cusCountry: order.shipping_country || "Bangladesh",
        cusPostcode: order.shipping_zip || "0000",
        productName: reason,
        productCategory: "general",
        productProfile: "general",
        numOfItem,
        valueA: order.order_number,
        valueB: String(order.id),
        valueC: String(payment.id),
        valueD: "",
      });

      await PaymentModel.update(payment.id, {
        gatewaySessionId: initRes.sessionKey,
        checkoutUrl: initRes.gatewayPageUrl,
      });
      await OrderModel.setCheckoutUrl(order.id, initRes.gatewayPageUrl, initRes.sessionKey);
      return buildCheckoutResponse(
        order,
        payment,
        payAmount,
        payCurrency,
        methodCode,
        initRes.gatewayPageUrl,
        initRes.sessionKey,
      );
    } catch (err) {
      await markAttemptFailed(payment.id, err);
      try {
        await OrderModel.markFailed(order.id);
      } catch (markErr) {
        console.error("Failed to mark order failed after SSLCommerz error:", markErr);
      }
      if (err instanceof AppError) throw err;
      const message = err instanceof Error ? err.message : "Unknown SSLCommerz error";
      throw new AppError(`SSLCommerz checkout failed: ${message}`, 502);
    }
  },

  async handleStripeWebhook(payload: Buffer | string, signature: string): Promise<void> {
    const loaded = await loadCredentials("stripe");
    const cfg = resolveStripeConfig(loaded.creds, loaded.settings);

    let event: Stripe.Event;
    if (cfg.webhookSecret) {
      if (!signature) throw new AppError("Missing Stripe-Signature header.", 400);
      try {
        event = constructStripeEvent(cfg.secretKey, payload, signature, cfg.webhookSecret);
      } catch (err) {
        const message = err instanceof Error ? err.message : "invalid signature";
        throw new AppError(`Stripe webhook signature verification failed: ${message}`, 400);
      }
    } else {
      try {
        const text = Buffer.isBuffer(payload) ? payload.toString("utf8") : String(payload);
        event = JSON.parse(text) as Stripe.Event;
      } catch {
        throw new AppError("Invalid Stripe webhook payload.", 400);
      }
    }

    // HRM payroll payouts (Stripe Checkout) share this verified webhook endpoint.
    // Payout events are identified and fully handled before storefront logic.
    if (await HrmPayrollService.handleStripeEvent(event)) {
      return;
    }

    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        const session = event.data.object as Stripe.Checkout.Session;
        await handleStripeSessionSuccess(session);
        return;
      }
      case "checkout.session.expired": {
        const session = event.data.object as Stripe.Checkout.Session;
        await handleStripeSessionFail(session, "cancelled");
        return;
      }
      case "checkout.session.async_payment_failed": {
        const session = event.data.object as Stripe.Checkout.Session;
        await handleStripeSessionFail(session, "failed");
        return;
      }
      case "payment_intent.succeeded": {
        const intent = event.data.object as Stripe.PaymentIntent;
        const tranId = stripeMetaTranId(intent.metadata);
        if (tranId) {
          await markSuccessByTransactionId(tranId);
        } else if (intent.metadata?.payment_id) {
          const payment = await PaymentModel.findById(Number(intent.metadata.payment_id));
          if (payment) await markSuccessByTransactionId(payment.transaction_id);
        }
        return;
      }
      case "payment_intent.payment_failed": {
        const intent = event.data.object as Stripe.PaymentIntent;
        const tranId = stripeMetaTranId(intent.metadata);
        if (tranId) await markFailedByTransactionId(tranId, "failed");
        return;
      }
      case "charge.succeeded": {
        const charge = event.data.object as Stripe.Charge;
        const tranId = stripeMetaTranId(charge.metadata);
        if (tranId) await markSuccessByTransactionId(tranId);
        return;
      }
      case "charge.failed": {
        const charge = event.data.object as Stripe.Charge;
        const tranId = stripeMetaTranId(charge.metadata);
        if (tranId) await markFailedByTransactionId(tranId, "failed");
        return;
      }
      case "charge.refunded": {
        const charge = event.data.object as Stripe.Charge;
        const tranId = stripeMetaTranId(charge.metadata);
        if (tranId) await markFailedByTransactionId(tranId, "cancelled");
        return;
      }
      default:
        return;
    }
  },

  async handleSSLCommerzIpn(ipn: SSLCommerzIpnPayload): Promise<PaymentRecord> {
    const tranId = String(ipn.tran_id || "").trim();
    if (!tranId) throw new AppError("tran_id is required.", 400);

    const payment = await PaymentModel.findByTransactionId(tranId);
    if (!payment) throw new AppError("Payment not found.", 404);
    if (payment.status === "success") return payment;

    const loaded = await loadCredentials("sslcommerz");
    const cfg = resolveSSLConfig(loaded.creds, loaded.settings);
    let status = String(ipn.status || "").toUpperCase().trim();
    const valId = String(ipn.val_id || "").trim();
    const raw = JSON.stringify(ipn);

    if (status === "VALID" || status === "VALIDATED") {
      if (!cfg.storeId || !cfg.storePassword) {
        throw new AppError("SSLCommerz store credentials are not configured.", 400);
      }
      try {
        const verification = valId
          ? await validateSSLCommerzPayment(
              { storeId: cfg.storeId, storePassword: cfg.storePassword, isSandbox: cfg.isSandbox },
              valId,
            )
          : await querySSLCommerzByTranId(
              { storeId: cfg.storeId, storePassword: cfg.storePassword, isSandbox: cfg.isSandbox },
              tranId,
            );
        if (!verification.status) throw new Error("Empty verification status");
        status = verification.status.toUpperCase().trim();
      } catch (err) {
        console.error("SSLCommerz IPN verification failed:", err);
        throw new AppError("SSLCommerz payment verification failed.", 502);
      }
    }

    if (status === "VALID" || status === "VALIDATED") {
      return markSuccessByTransactionId(tranId, raw);
    }
    if (status === "FAILED") {
      return markFailedByTransactionId(tranId, "failed", raw);
    }
    if (status === "CANCELLED" || status === "CANCELED") {
      return markFailedByTransactionId(tranId, "cancelled", raw);
    }

    await PaymentModel.update(payment.id, { gatewayResponse: raw });
    return (await PaymentModel.findById(payment.id)) ?? payment;
  },

  async verifyStripeSession(sessionId: string): Promise<PaymentResponse> {
    const loaded = await loadCredentials("stripe");
    const cfg = resolveStripeConfig(loaded.creds, loaded.settings);
    if (!cfg.secretKey) throw new AppError("Stripe secret key is not configured.", 400);

    let session: Stripe.Checkout.Session;
    try {
      session = await retrieveStripeCheckoutSession(cfg.secretKey, sessionId);
    } catch (err) {
      const message = err instanceof Error ? err.message : "unknown error";
      throw new AppError(`Failed to fetch Stripe session: ${message}`, 502);
    }

    if (session.payment_status === "paid" || session.status === "complete") {
      await handleStripeSessionSuccess(session);
    }

    let payment = await PaymentModel.findBySessionId(sessionId);
    if (!payment && session.client_reference_id) {
      payment = await PaymentModel.findByTransactionId(session.client_reference_id);
    }
    if (!payment && session.metadata?.transaction_id) {
      payment = await PaymentModel.findByTransactionId(session.metadata.transaction_id);
    }
    if (!payment) throw new AppError("Payment not found.", 404);
    return toPaymentResponse(payment);
  },

  async verifySSLCommerzSession(
    tranId: string,
    statusParam?: string,
    valIdParam?: string,
  ): Promise<PaymentResponse> {
    const payment = await PaymentModel.findByTransactionId(tranId);
    if (!payment) throw new AppError("Payment not found.", 404);
    if (payment.status === "success") return toPaymentResponse(payment);

    const loaded = await loadCredentials("sslcommerz");
    const cfg = resolveSSLConfig(loaded.creds, loaded.settings);
    const requested = String(statusParam || "").toUpperCase().trim();
    const valId = String(valIdParam || "").trim();

    let verifiedStatus = "";
    if (cfg.storeId && cfg.storePassword) {
      try {
        const verification = valId
          ? await validateSSLCommerzPayment(
              { storeId: cfg.storeId, storePassword: cfg.storePassword, isSandbox: cfg.isSandbox },
              valId,
            )
          : await querySSLCommerzByTranId(
              { storeId: cfg.storeId, storePassword: cfg.storePassword, isSandbox: cfg.isSandbox },
              tranId,
            );
        verifiedStatus = (verification.status || "").toUpperCase().trim();
      } catch (err) {
        console.error("SSLCommerz verify session failed:", err);
      }
    }

    let finalStatus = verifiedStatus;
    const verifiedTerminal = new Set([
      "VALID",
      "VALIDATED",
      "SUCCESS",
      "FAILED",
      "CANCELLED",
      "CANCELED",
    ]).has(verifiedStatus);
    if (!verifiedTerminal) {
      if (requested === "FAILED" || requested === "CANCELLED" || requested === "CANCELED") {
        finalStatus = requested;
      } else if (
        !verifiedStatus &&
        (requested === "SUCCESS" || requested === "VALID" || requested === "VALIDATED")
      ) {
        // Never mark an order paid from a client-supplied status without gateway verification.
        throw new AppError("Unable to verify payment with SSLCommerz.", 502);
      } else {
        return toPaymentResponse((await PaymentModel.findById(payment.id)) ?? payment);
      }
    }

    if (finalStatus === "VALID" || finalStatus === "VALIDATED" || finalStatus === "SUCCESS") {
      return toPaymentResponse(await markSuccessByTransactionId(tranId));
    }
    if (finalStatus === "FAILED") {
      return toPaymentResponse(await markFailedByTransactionId(tranId, "failed"));
    }
    if (finalStatus === "CANCELLED" || finalStatus === "CANCELED") {
      return toPaymentResponse(await markFailedByTransactionId(tranId, "cancelled"));
    }
    return toPaymentResponse((await PaymentModel.findById(payment.id)) ?? payment);
  },

  async getById(id: number): Promise<PaymentResponse> {
    const payment = await PaymentModel.findById(id);
    if (!payment) throw new AppError("Payment not found.", 404);
    return toPaymentResponse(payment);
  },

  async getByTransactionId(transactionId: string): Promise<PaymentResponse> {
    const payment = await PaymentModel.findByTransactionId(transactionId);
    if (!payment) throw new AppError("Payment not found.", 404);
    return toPaymentResponse(payment);
  },

  async listByUser(userId: string): Promise<PaymentResponse[]> {
    const rows = await PaymentModel.listByUser(userId);
    return rows.map(toPaymentResponse);
  },

  async listPayments(filters: PaymentListFilters): Promise<PaymentListResult> {
    const { items, total } = await PaymentModel.list(filters);
    const aggregateRows = await PaymentModel.aggregate({ userId: filters.userId });
    const summary = await buildPaymentSummary(aggregateRows);
    return {
      payments: items.map(toPaymentResponse),
      pagination: {
        page: filters.page,
        limit: filters.limit,
        total,
        totalPages: Math.ceil(total / filters.limit) || 0,
      },
      summary,
    };
  },
};
