import type Stripe from "stripe";
import { env } from "../../config/env";
import { query } from "../../config/db";
import type { PaymentMethodRecord } from "../../models/payment-method.model";
import type { SiteSettingsRecord } from "../../models/site-settings.model";
import { decryptCredentials } from "../../utils/secret-crypto";
import {
  createStripeCheckoutSession,
  expireStripeCheckoutSession,
  retrieveStripeCheckoutSession,
} from "../payment/stripe.client";

export type PayoutProviderCode = "stripe" | "cash";

export const PAYOUT_PROVIDER_CODES: PayoutProviderCode[] = ["stripe", "cash"];

export interface PayoutProviderInfo {
  code: PayoutProviderCode;
  displayName: string;
  description: string;
  manual: boolean;
  configured: boolean;
  method: "stripe_checkout" | "cash_confirmation";
  /** True only for gateways whose payment result is verified by the provider. */
  gateway_verified: boolean;
}

export interface StripePayoutConfig {
  secretKey: string;
  webhookSecret: string;
}

function pickCred(creds: Record<string, string>, keys: string[]): string {
  for (const key of keys) {
    const value = creds[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

/**
 * Resolve Stripe credentials from the same sources used by storefront payments:
 * environment variables, encrypted payment_methods credentials, then site settings.
 */
export async function resolveStripePayoutConfig(): Promise<StripePayoutConfig> {
  let creds: Record<string, string> = {};
  let settings: SiteSettingsRecord | null = null;
  try {
    const { rows } = await query<Pick<PaymentMethodRecord, "credentials">>(
      "SELECT credentials FROM payment_methods WHERE code = 'stripe' LIMIT 1",
    );
    if (rows[0]?.credentials) creds = decryptCredentials(rows[0].credentials);
  } catch {
    creds = {};
  }
  try {
    const { rows } = await query<SiteSettingsRecord>(
      "SELECT * FROM site_settings ORDER BY id ASC LIMIT 1",
    );
    settings = rows[0] ?? null;
  } catch {
    settings = null;
  }

  const secretKey =
    (process.env.STRIPE_SECRET_KEY ?? "").trim() ||
    pickCred(creds, ["stripe_secret_key", "secret_key", "secretKey", "api_key"]) ||
    (settings?.stripe_secret_key ?? "").trim();
  const webhookSecret =
    (process.env.STRIPE_WEBHOOK_SECRET ?? "").trim() ||
    pickCred(creds, ["stripe_webhook_secret", "webhook_secret", "webhookSecret"]) ||
    (settings?.stripe_webhook_secret ?? "").trim();

  return { secretKey, webhookSecret };
}

export async function resolveStripeSecretKey(): Promise<string | null> {
  const cfg = await resolveStripePayoutConfig();
  return cfg.secretKey || null;
}

export function isPayoutProviderCode(value: unknown): value is PayoutProviderCode {
  return value === "stripe" || value === "cash";
}

export async function listPayoutProviders(): Promise<PayoutProviderInfo[]> {
  const secretKey = await resolveStripeSecretKey();
  return [
    {
      code: "stripe",
      displayName: "Stripe Checkout",
      description:
        "Create a real Stripe Checkout Session and redirect to Stripe. The payout is marked paid only after the payment is verified by Stripe via webhook or backend session verification.",
      manual: false,
      configured: Boolean(secretKey),
      method: "stripe_checkout",
      gateway_verified: true,
    },
    {
      code: "cash",
      displayName: "Cash (employee confirmation)",
      description:
        "Email the employee a secure, expiring link to confirm they received the cash payout. Confirmation records an employee-confirmed cash payout; it is not a gateway-verified money transfer.",
      manual: true,
      configured: true,
      method: "cash_confirmation",
      gateway_verified: false,
    },
  ];
}

export interface CreateStripePayoutCheckoutInput {
  payoutId: string;
  amount: number;
  currency: string;
  productName: string;
  successUrl: string;
  cancelUrl: string;
  customerEmail?: string | null;
  idempotencyKey?: string | null;
  metadata?: Record<string, string>;
}

export async function createPayoutStripeCheckoutSession(
  input: CreateStripePayoutCheckoutInput,
): Promise<{
  sessionId: string;
  checkoutUrl: string;
  paymentIntentId: string | null;
  stripePaymentStatus: string | null;
}> {
  const secretKey = await resolveStripeSecretKey();
  if (!secretKey) {
    throw new Error("Stripe is not configured. Add a Stripe secret key in payment settings.");
  }
  if (!(input.amount > 0)) {
    throw new Error("Payout amount must be greater than zero.");
  }
  const session = await createStripeCheckoutSession(secretKey, {
    amount: input.amount,
    currency: input.currency,
    productName: input.productName,
    successUrl: input.successUrl,
    cancelUrl: input.cancelUrl,
    clientRef: input.payoutId,
    customerEmail: input.customerEmail ?? undefined,
    metadata: {
      kind: "hrm_payroll_payout",
      payout_id: input.payoutId,
      ...(input.metadata ?? {}),
    },
    idempotencyKey: input.idempotencyKey ?? undefined,
  });
  if (!session.id || !session.url) {
    throw new Error("Stripe did not return a Checkout Session URL.");
  }
  const paymentIntent =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id ?? null;
  return {
    sessionId: session.id,
    checkoutUrl: session.url,
    paymentIntentId: paymentIntent,
    stripePaymentStatus: session.payment_status ?? null,
  };
}

export async function retrievePayoutStripeSession(
  sessionId: string,
): Promise<Stripe.Checkout.Session> {
  const secretKey = await resolveStripeSecretKey();
  if (!secretKey) {
    throw new Error("Stripe is not configured. Add a Stripe secret key in payment settings.");
  }
  return retrieveStripeCheckoutSession(secretKey, sessionId);
}

export async function expirePayoutStripeSession(
  sessionId: string,
): Promise<Stripe.Checkout.Session> {
  const secretKey = await resolveStripeSecretKey();
  if (!secretKey) {
    throw new Error("Stripe is not configured. Add a Stripe secret key in payment settings.");
  }
  return expireStripeCheckoutSession(secretKey, sessionId);
}

export function stripePayoutSuccessUrl(payoutId: string, frontendBase: string): string {
  return `${frontendBase.replace(/\/+$/, "")}/admin/hrm/payouts?payout_id=${encodeURIComponent(
    payoutId,
  )}&stripe_session_id={CHECKOUT_SESSION_ID}`;
}

export function stripePayoutCancelUrl(payoutId: string, frontendBase: string): string {
  return `${frontendBase.replace(/\/+$/, "")}/admin/hrm/payouts?payout_id=${encodeURIComponent(
    payoutId,
  )}&stripe_cancelled=1`;
}

export function stripeEventPayoutId(event: Stripe.Event): string | null {
  const obj = event.data?.object as
    | { metadata?: Record<string, string> | null; client_reference_id?: string | null }
    | undefined;
  const fromMeta = obj?.metadata?.payout_id;
  if (typeof fromMeta === "string" && fromMeta.trim()) return fromMeta.trim();
  if (
    (event.type.startsWith("checkout.session.") || event.type === "checkout.session.expired") &&
    typeof obj?.client_reference_id === "string" &&
    obj.client_reference_id.trim()
  ) {
    return obj.client_reference_id.trim();
  }
  return null;
}

export function frontendBaseUrl(): string {
  return (env.CLIENT_URL.split(",")[0] || "http://localhost:3000").trim().replace(/\/+$/, "");
}
