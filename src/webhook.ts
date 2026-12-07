/**
 * k9o-stripe — webhook receiver.
 *
 * The platform gateway verifies the `Stripe-Signature` header (scheme
 * `stripe-v1`, declared in manifest.ts `webhook_ingress`) BEFORE dispatch.
 * This module performs NO signature verification and
 * reads no signing secret; it only normalises deliveries the gateway has
 * already verified.
 *
 * Event types are dotted (`customer.subscription.created`,
 * `invoice.payment_succeeded`, etc.) and are read from the parsed body
 * (`event.type`), not from a header. The event `id` (`evt_*`) lives inside the
 * signed body and is the idempotency key (see handleWebhook).
 */

export type StripeEventType =
  | "customer.created"
  | "customer.updated"
  | "customer.deleted"
  | "customer.subscription.created"
  | "customer.subscription.updated"
  | "customer.subscription.deleted"
  | "invoice.created"
  | "invoice.finalized"
  | "invoice.payment_succeeded"
  | "invoice.payment_failed"
  | "payment_intent.succeeded"
  | "payment_intent.payment_failed"
  | "charge.succeeded"
  | "charge.refunded"
  | "unknown";

export type NormalisedEvent = {
  eventType: StripeEventType;
  /** Stripe event identifier (`evt_*`) — used for idempotency deduplication */
  eventId: string;
  /** `direct` for a delivery that names no account (this extension has no Connect); otherwise the `account` field's value */
  connectedAccountId: string;
  /** Top-level `livemode` flag distinguishes test events from production */
  livemode: boolean;
  /** Raw event payload — preserved verbatim for the event ledger */
  payload: Record<string, unknown>;
  /** `event.data.object` — the resource that triggered the event */
  resource: Record<string, unknown>;
  receivedAtMs: number;
};

/** The key of every row written for a delivery that names no account (the platform's own Stripe account). Not personal data. */
export const DIRECT_ACCOUNT = "direct";

export const KNOWN_EVENT_TYPES = new Set<string>([
  "customer.created",
  "customer.updated",
  "customer.deleted",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.created",
  "invoice.finalized",
  "invoice.payment_succeeded",
  "invoice.payment_failed",
  "payment_intent.succeeded",
  "payment_intent.payment_failed",
  "charge.succeeded",
  "charge.refunded",
]);

/**
 * normaliseWebhook — convert a gateway-verified webhook body into a NormalisedEvent.
 *
 * The gateway has verified the signature; the caller invokes this with the parsed JSON body.
 * Returns a row ready for insert into stripe_events.
 */
export function normaliseWebhook(body: Record<string, unknown>): NormalisedEvent {
  const typeStr = String(body["type"] ?? "");
  const eventType: StripeEventType = (KNOWN_EVENT_TYPES.has(typeStr) ? typeStr : "unknown") as StripeEventType;
  const eventId = String(body["id"] ?? "");
  const named = String(body["account"] ?? "");
  const connectedAccountId = named === "" ? DIRECT_ACCOUNT : named;
  const livemode = Boolean(body["livemode"]);
  const data = body["data"] as Record<string, unknown> | undefined;
  const resource = (data?.["object"] as Record<string, unknown> | undefined) ?? {};

  return {
    eventType,
    eventId,
    connectedAccountId,
    livemode,
    payload: body,
    resource,
    receivedAtMs: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Entity extractors — pull row shapes for materialised view inserts
// ---------------------------------------------------------------------------

/** A stored email is trimmed and lower-cased; anything that is not a non-empty string is null. */
export function normaliseEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  return v === "" ? null : v;
}

export type CustomerRow = {
  connectedAccountId: string;
  customerId: string;
  email: string;
  name: string;
  livemode: boolean;
  defaultCurrency: string;
  delinquent: boolean;
  createdAtStripe: number; // unix seconds
  lastEventAtMs: number;
};

export function extractCustomerRow(event: NormalisedEvent): CustomerRow | null {
  if (!event.eventType.startsWith("customer.") || event.eventType.startsWith("customer.subscription.")) {
    return null;
  }
  const r = event.resource;
  return {
    connectedAccountId: event.connectedAccountId,
    customerId: String(r["id"] ?? ""),
    // Stored trimmed and lower-cased, so an erasure that looks the address up finds it.
    email: normaliseEmail(r["email"]) ?? "",
    name: String(r["name"] ?? ""),
    livemode: Boolean(r["livemode"]),
    defaultCurrency: String(r["currency"] ?? "usd"),
    delinquent: Boolean(r["delinquent"]),
    createdAtStripe: Number(r["created"] ?? 0),
    lastEventAtMs: event.receivedAtMs,
  };
}

export type SubscriptionRow = {
  connectedAccountId: string;
  subscriptionId: string;
  customerId: string;
  status: string;
  currentPeriodStart: number;
  currentPeriodEnd: number;
  cancelAtPeriodEnd: boolean;
  collectionMethod: string;
  livemode: boolean;
  createdAtStripe: number;
  lastEventAtMs: number;
};

export function extractSubscriptionRow(event: NormalisedEvent): SubscriptionRow | null {
  if (!event.eventType.startsWith("customer.subscription.")) return null;
  const r = event.resource;
  return {
    connectedAccountId: event.connectedAccountId,
    subscriptionId: String(r["id"] ?? ""),
    customerId: String(r["customer"] ?? ""),
    status: String(r["status"] ?? "incomplete"),
    currentPeriodStart: Number(r["current_period_start"] ?? 0),
    currentPeriodEnd: Number(r["current_period_end"] ?? 0),
    cancelAtPeriodEnd: Boolean(r["cancel_at_period_end"]),
    collectionMethod: String(r["collection_method"] ?? "charge_automatically"),
    livemode: Boolean(r["livemode"]),
    createdAtStripe: Number(r["created"] ?? 0),
    lastEventAtMs: event.receivedAtMs,
  };
}

export type InvoiceRow = {
  connectedAccountId: string;
  invoiceId: string;
  customerId: string;
  /** The invoice's `customer_email`, normalised; null when the object carries none. */
  email: string | null;
  subscriptionId: string | null;
  status: string;
  amountDue: number; // smallest currency unit (cents for USD)
  amountPaid: number;
  amountRemaining: number;
  currency: string;
  hostedInvoiceUrl: string;
  livemode: boolean;
  createdAtStripe: number;
  lastEventAtMs: number;
};

export function extractInvoiceRow(event: NormalisedEvent): InvoiceRow | null {
  if (!event.eventType.startsWith("invoice.")) return null;
  const r = event.resource;
  const sub = r["subscription"];
  return {
    connectedAccountId: event.connectedAccountId,
    invoiceId: String(r["id"] ?? ""),
    customerId: String(r["customer"] ?? ""),
    email: normaliseEmail(r["customer_email"]),
    subscriptionId: sub ? String(sub) : null,
    status: String(r["status"] ?? "draft"),
    amountDue: Number(r["amount_due"] ?? 0),
    amountPaid: Number(r["amount_paid"] ?? 0),
    amountRemaining: Number(r["amount_remaining"] ?? 0),
    currency: String(r["currency"] ?? "usd"),
    hostedInvoiceUrl: String(r["hosted_invoice_url"] ?? ""),
    livemode: Boolean(r["livemode"]),
    createdAtStripe: Number(r["created"] ?? 0),
    lastEventAtMs: event.receivedAtMs,
  };
}

export type PaymentIntentRow = {
  connectedAccountId: string;
  paymentIntentId: string;
  customerId: string;
  /** The payment intent's `receipt_email`, normalised; null when the object carries none. */
  email: string | null;
  status: string;
  amount: number;
  amountReceived: number;
  currency: string;
  paymentMethodTypes: string[];
  livemode: boolean;
  createdAtStripe: number;
  lastEventAtMs: number;
};

export function extractPaymentIntentRow(event: NormalisedEvent): PaymentIntentRow | null {
  if (!event.eventType.startsWith("payment_intent.")) return null;
  const r = event.resource;
  const pmt = r["payment_method_types"];
  return {
    connectedAccountId: event.connectedAccountId,
    paymentIntentId: String(r["id"] ?? ""),
    customerId: String(r["customer"] ?? ""),
    email: normaliseEmail(r["receipt_email"]),
    status: String(r["status"] ?? "requires_payment_method"),
    amount: Number(r["amount"] ?? 0),
    amountReceived: Number(r["amount_received"] ?? 0),
    currency: String(r["currency"] ?? "usd"),
    paymentMethodTypes: Array.isArray(pmt) ? (pmt as unknown[]).map(String) : [],
    livemode: Boolean(r["livemode"]),
    createdAtStripe: Number(r["created"] ?? 0),
    lastEventAtMs: event.receivedAtMs,
  };
}
