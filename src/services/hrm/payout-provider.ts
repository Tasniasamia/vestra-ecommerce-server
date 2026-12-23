import Stripe from "stripe";
import { query } from "../../config/db";
import { decryptCredentials } from "../../utils/secret-crypto";

export interface PayoutCreationRequest {
  payoutId: string;
  idempotencyKey?: string | null;
  amount: number;
  currency: string;
  employeeName: string;
  paymentMethod?: string | null;
  destinationMasked?: string | null;
  destinationAccountId?: string | null;
  note?: string | null;
}

export interface PayoutCreationResult {
  provider: string;
  providerReference: string | null;
  status: "pending" | "paid" | "failed";
  note?: string | null;
  paymentMethod?: string | null;
}

export interface PayoutSettlementRequest {
  payoutId: string;
  amount: number;
  currency: string;
  providerReference: string;
  paymentMethod: string;
  paidAt?: string;
  note?: string | null;
}

export interface PayoutSettlementResult {
  providerReference: string;
  paymentMethod: string;
  paidAt: string;
  note: string | null;
}

export interface PayoutCancellationRequest {
  payoutId: string;
  reason?: string | null;
}

/**
 * Provider-independent payroll payout boundary. Implementations must be
 * idempotent by payoutId and must never fabricate a successful transfer.
 */
export interface PayrollPayoutProvider {
  readonly code: string;
  readonly displayName: string;
  readonly description: string;
  readonly manual: boolean;
  isConfigured(): Promise<boolean>;
  createPayout(request: PayoutCreationRequest): Promise<PayoutCreationResult>;
  settlePayout(request: PayoutSettlementRequest): Promise<PayoutSettlementResult>;
  cancelPayout(request: PayoutCancellationRequest): Promise<void>;
}

/**
 * Manual settlement provider: payroll staff execute the bank/mobile-wallet/cash
 * disbursement outside the system and record the real external reference here.
 * It never invents a reference or marks a payout paid without one.
 */
export class ManualPayoutProvider implements PayrollPayoutProvider {
  readonly code = "manual";
  readonly displayName = "Manual bank / cash settlement";
  readonly description =
    "Execute the transfer outside the system (bank, mobile wallet or cash) and record the real external reference to settle.";
  readonly manual = true;

  async isConfigured(): Promise<boolean> {
    return true;
  }

  async createPayout(_request: PayoutCreationRequest): Promise<PayoutCreationResult> {
    return {
      provider: this.code,
      providerReference: null,
      status: "pending",
    };
  }

  async settlePayout(request: PayoutSettlementRequest): Promise<PayoutSettlementResult> {
    const reference = request.providerReference.trim();
    const method = request.paymentMethod.trim();
    if (!reference) {
      throw new Error("A real external payment reference is required to settle a manual payout.");
    }
    if (!method) {
      throw new Error("A payment method is required to settle a payout.");
    }
    const paidAt = request.paidAt ? new Date(request.paidAt) : new Date();
    if (Number.isNaN(paidAt.getTime())) {
      throw new Error("Invalid payout settlement time.");
    }
    return {
      providerReference: reference,
      paymentMethod: method,
      paidAt: paidAt.toISOString(),
      note: request.note?.trim() || null,
    };
  }

  async cancelPayout(_request: PayoutCancellationRequest): Promise<void> {
    // Pending manual payouts have no external side effect to reverse.
  }
}

/**
 * Resolve the Stripe secret key from the same payment configuration used by the
 * storefront (payment_methods.code = 'stripe', encrypted credentials) or env.
 * No secret key means the provider is unavailable and hidden/disabled in the UI.
 */
export async function resolveStripeSecretKey(): Promise<string | null> {
  const fromEnv = (process.env.STRIPE_SECRET_KEY ?? "").trim();
  if (fromEnv) return fromEnv;
  try {
    const { rows } = await query<{ credentials: string | null }>(
      "SELECT credentials FROM payment_methods WHERE code = 'stripe' LIMIT 1",
    );
    const raw = rows[0]?.credentials;
    if (!raw) return null;
    const creds = decryptCredentials(raw);
    const key =
      creds.stripe_secret_key || creds.secret_key || creds.secretKey || creds.api_key || "";
    return key.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Stripe payout provider using real Stripe transfers to a connected account.
 * Requires a configured Stripe secret key and a destination `acct_...` id.
 * The payout is only marked paid when Stripe confirms the transfer.
 */
export class StripePayoutProvider implements PayrollPayoutProvider {
  readonly code = "stripe";
  readonly displayName = "Stripe transfer (connected account)";
  readonly description =
    "Send funds to an employee's Stripe connected account (acct_...) using Stripe Transfers. Requires Stripe to be configured and real provider confirmation.";
  readonly manual = false;

  async isConfigured(): Promise<boolean> {
    return Boolean(await resolveStripeSecretKey());
  }

  async createPayout(request: PayoutCreationRequest): Promise<PayoutCreationResult> {
    const secretKey = await resolveStripeSecretKey();
    if (!secretKey) {
      throw new Error("Stripe is not configured. Add a Stripe secret key in payment settings.");
    }
    const destination = request.destinationAccountId?.trim();
    if (!destination || !/^acct_[A-Za-z0-9]+$/.test(destination)) {
      throw new Error("A valid Stripe connected account id (acct_...) is required.");
    }
    if (!(request.amount > 0)) {
      throw new Error("Payout amount must be greater than zero.");
    }

    const stripe = new Stripe(secretKey);
    const amountMinor = Math.round(request.amount * 100);
    try {
      const transfer = await stripe.transfers.create(
        {
          amount: amountMinor,
          currency: request.currency.toLowerCase(),
          destination,
          transfer_group: request.idempotencyKey || request.payoutId || undefined,
          description: `VESTRA payroll payout — ${request.employeeName}`,
          metadata: {
            employee_name: request.employeeName,
            payout_id: request.payoutId || "",
            destination_masked: request.destinationMasked ?? "",
          },
        },
        request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : undefined,
      );
      if (!transfer.id) {
        throw new Error("Stripe did not confirm the transfer.");
      }
      return {
        provider: this.code,
        providerReference: transfer.id,
        status: "paid",
        paymentMethod: "stripe_transfer",
        note: request.note?.trim() || `Stripe transfer ${transfer.id}`,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Stripe transfer failed.";
      throw new Error(`Stripe transfer failed: ${message}`);
    }
  }

  async settlePayout(_request: PayoutSettlementRequest): Promise<PayoutSettlementResult> {
    throw new Error(
      "Stripe payouts settle automatically when Stripe confirms the transfer; manual settlement is not applicable.",
    );
  }

  async cancelPayout(request: PayoutCancellationRequest): Promise<void> {
    // Stripe payouts are confirmed immediately on creation; only pending records can be
    // cancelled and Stripe payouts are never left pending.
    throw new Error(
      `Stripe payout ${request.payoutId} cannot be cancelled after transfer creation; reverse it in Stripe if needed.`,
    );
  }
}

const providers = new Map<string, PayrollPayoutProvider>();
providers.set("manual", new ManualPayoutProvider());
providers.set("stripe", new StripePayoutProvider());

export function getPayoutProvider(code = "manual"): PayrollPayoutProvider {
  const provider = providers.get(code);
  if (!provider) {
    throw new Error(`Unsupported payout provider: ${code}`);
  }
  return provider;
}

export async function listPayoutProviders(): Promise<
  Array<{
    code: string;
    displayName: string;
    description: string;
    manual: boolean;
    configured: boolean;
  }>
> {
  const list = Array.from(providers.values());
  const configured = await Promise.all(list.map((p) => p.isConfigured().catch(() => false)));
  return list.map((provider, index) => ({
    code: provider.code,
    displayName: provider.displayName,
    description: provider.description,
    manual: provider.manual,
    configured: configured[index],
  }));
}
