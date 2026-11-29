import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Payments, through the central Burst Brain payments platform (the admin at admin.burstbrainconcepts.site).
 * This app never talks to a card or bank processor and holds no processor keys. It only holds a platform key
 * (PAYMENTS_API_KEY, starts with "bbp_") that can create and look up ITS OWN checkouts, and a webhook secret
 * (PAYMENTS_WEBHOOK_SECRET) used to check that an event really came from the platform.
 *
 * The customer is sent to the platform's hosted payment page, and the platform tells this app (webhook) and lets it
 * ask (verify) whether the money arrived. Both paths feed the same code, so the order is marked paid once.
 */

export type PaymentErrorCode =
  | "NOT_CONFIGURED"
  | "GATEWAY_ERROR"
  | "ORDER_NOT_FOUND"
  | "ORDER_CANCELLED"
  | "ALREADY_PAID"
  | "PAYMENT_NOT_FOUND"
  | "BAD_SIGNATURE";

export class PaymentError extends Error {
  constructor(
    public code: PaymentErrorCode,
    message: string
  ) {
    super(message);
    this.name = "PaymentError";
  }
}

export interface PaymentTransaction {
  /** "success", "failed" or "pending". */
  status: string;
  /** This app's own reference (TB-...). */
  reference: string;
  /** In kobo (1 naira = 100 kobo). */
  amount: number;
  currency: string;
  /** card, bank_transfer, ussd, bank, ... as the platform reports it. */
  channel: string | null;
  paidAt: string | null;
}

export interface PaymentClient {
  initialize(args: {
    email: string;
    amountKobo: number;
    reference: string;
    callbackUrl: string;
    description?: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ authorizationUrl: string; reference: string }>;
  verify(reference: string): Promise<PaymentTransaction>;
}

const DEFAULT_BASE = "https://www.burstbrainconcepts.site";

type FetchLike = typeof fetch;

export function createPaymentClient(apiKey: string, baseUrl: string = DEFAULT_BASE, fetchImpl: FetchLike = fetch): PaymentClient {
  const base = baseUrl.replace(/\/$/, "");
  const call = async (path: string, init?: RequestInit) => {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", ...(init?.headers ?? {}) },
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new PaymentError("GATEWAY_ERROR", "Could not reach the payment service. Please try again.");
    }
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return { res, body };
  };

  return {
    async initialize({ email, amountKobo, reference, callbackUrl, description, metadata }) {
      const { res, body } = await call("/api/v1/checkouts", {
        method: "POST",
        body: JSON.stringify({
          reference,
          amount: amountKobo,
          currency: "NGN",
          email,
          description,
          metadata,
          return_url: callbackUrl,
        }),
      });
      const url = body && typeof body.url === "string" ? body.url : "";
      if (!res.ok || !url.startsWith("https://")) {
        // The platform's message never contains our key, so it is safe to log.
        console.error("[payments] could not create a checkout:", res.status, (body as { error?: { message?: string } } | null)?.error?.message ?? "no message");
        throw new PaymentError("GATEWAY_ERROR", "The payment page could not be opened. Please try again.");
      }
      return { authorizationUrl: url, reference };
    },

    async verify(reference) {
      const { res, body } = await call(`/api/v1/checkouts?reference=${encodeURIComponent(reference)}`);
      if (res.status === 404) return { status: "pending", reference, amount: 0, currency: "", channel: null, paidAt: null };
      if (!res.ok || !body) {
        console.error("[payments] could not look up a checkout:", res.status);
        throw new PaymentError("GATEWAY_ERROR", "Could not check the payment. Please try again.");
      }
      return fromCheckout(body);
    },
  };
}

/** Normalise the platform's checkout object (the same shape in lookups and in the checkout.paid event). */
export function fromCheckout(c: Record<string, unknown>): PaymentTransaction {
  const state = String(c.status ?? "");
  return {
    status: state === "paid" ? "success" : state === "failed" ? "failed" : "pending",
    reference: String(c.reference ?? ""),
    amount: Number(c.amount ?? 0),
    currency: String(c.currency ?? ""),
    channel: typeof c.channel === "string" ? c.channel : null,
    paidAt: typeof c.paid_at === "string" ? c.paid_at : null,
  };
}

/** The client for the configured platform key, or a clear error when payments are not set up. */
export function getPaymentClient(env: Record<string, string | undefined> = process.env): PaymentClient {
  const key = env.PAYMENTS_API_KEY?.trim();
  if (!key) throw new PaymentError("NOT_CONFIGURED", "Online payment is not set up yet.");
  return createPaymentClient(key, env.PAYMENTS_API_URL?.trim() || DEFAULT_BASE);
}

const TOLERANCE_SECONDS = 5 * 60;

/**
 * The platform signs every event: header X-BB-Signature = "t=<unix seconds>,v1=<hex>", where v1 is the HMAC-SHA256 of
 * "<t>.<raw body>" keyed with the webhook secret. Old timestamps are refused so a captured request cannot be replayed.
 */
export function verifyWebhookSignature(rawBody: string, header: string | null, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim().split("="));
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  if (!Number.isFinite(t) || Math.abs(nowSeconds - t) > TOLERANCE_SECONDS) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  const a = Buffer.from(expected);
  return parts.some(([k, v]) => {
    if (k !== "v1" || !v) return false;
    const b = Buffer.from(v);
    return a.length === b.length && timingSafeEqual(a, b);
  });
}
