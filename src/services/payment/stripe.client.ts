import Stripe from "stripe";

export interface StripeCheckoutSessionParams {
  /** Amount in major currency units (e.g. 120.50 USD). */
  amount: number;
  currency: string;
  productName: string;
  successUrl: string;
  cancelUrl: string;
  clientRef: string;
  customerEmail?: string;
  metadata?: Record<string, string>;
  idempotencyKey?: string;
}

function newStripeClient(secretKey: string): Stripe {
  return new Stripe(secretKey);
}

export async function createStripeCheckoutSession(
  secretKey: string,
  params: StripeCheckoutSessionParams,
): Promise<Stripe.Checkout.Session> {
  const stripe = newStripeClient(secretKey);
  return stripe.checkout.sessions.create(
    {
      mode: "payment",
      line_items: [
        {
          price_data: {
            currency: params.currency.toLowerCase(),
            product_data: { name: params.productName },
            unit_amount: Math.round(params.amount * 100),
          },
          quantity: 1,
        },
      ],
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      client_reference_id: params.clientRef,
      ...(params.customerEmail ? { customer_email: params.customerEmail } : {}),
      ...(params.metadata
        ? { metadata: params.metadata, payment_intent_data: { metadata: params.metadata } }
        : {}),
    },
    params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : undefined,
  );
}

export async function retrieveStripeCheckoutSession(
  secretKey: string,
  sessionId: string,
): Promise<Stripe.Checkout.Session> {
  const stripe = newStripeClient(secretKey);
  return stripe.checkout.sessions.retrieve(sessionId);
}

export async function expireStripeCheckoutSession(
  secretKey: string,
  sessionId: string,
): Promise<Stripe.Checkout.Session> {
  const stripe = newStripeClient(secretKey);
  return stripe.checkout.sessions.expire(sessionId);
}

export function constructStripeEvent(
  secretKey: string,
  payload: Buffer | string,
  signature: string,
  webhookSecret: string,
): Stripe.Event {
  // constructEvent only needs the webhook secret; a placeholder key keeps Stripe
  // from complaining when the API secret is not configured on this environment.
  const stripe = newStripeClient(secretKey || "sk_test_webhook_verification_only");
  return stripe.webhooks.constructEvent(payload, signature, webhookSecret);
}
