/**
 * ingestDelivery — the stateless webhook ingest the packaged function runs.
 *
 * Reached only for a delivery the platform gateway already verified
 * (`webhook_ingress[signature_scheme=stripe-v1]`); no signature is checked and no
 * signing secret is read here. The function holds no install state: everything
 * it needs is in the delivery and the per-dispatch client's `tables`.
 *
 * Idempotency (gateway delivery is at-least-once, a throw is retried):
 *   - the key is the Stripe event `id` inside the signed body (the gateway's
 *     `deliveryId` is the fallback only when the body has no `id`);
 *   - the ledger row in `stripe_events` is written LAST, so a retry after a
 *     partial failure finds no ledger row and re-applies the entity upserts,
 *     which are idempotent on their composite primary keys;
 *   - the account's `stripe_sync_state` row (last event id and time) is written just before the ledger row, also
 *     idempotent on its primary key, and skipped when the delivery names no account;
 *   - a retry after full success finds the ledger row and returns `duplicate`.
 *
 * Not guaranteed here: ordering. Stripe does not order deliveries, and entity
 * upserts are last-write-wins, so an older event arriving late can overwrite a
 * newer state until the entity is next updated.
 */
import {
  normaliseEmail,
  extractCustomerRow,
  extractInvoiceRow,
  extractPaymentIntentRow,
  extractSubscriptionRow,
  normaliseWebhook,
  KNOWN_EVENT_TYPES,
  type NormalisedEvent,
} from "./webhook.ts";

/** The slice of `k9o.tables` this ingest uses (structural, so tests inject a fake). */
export type IngestTables = {
  upsert(
    tableName: string,
    row: Record<string, unknown>,
    opts?: { conflictTarget?: string[] },
  ): Promise<{ rowCount: number }>;
  query(
    tableName: string,
    filter?: Record<string, unknown>,
    opts?: { limit?: number },
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type IngestDelivery = {
  deliveryId: string;
  body: string;
  json?: unknown;
};

export const DROPPED_TABLE = "stripe_dropped_counts";
/** The key for an event type that is not one of the fourteen, so a body's `type` can never add a row per value. */
export const OTHER_EVENT_KEY = "other";

/** The install's enabled event types, or `undefined` when its settings could not be read. */
export type EnabledEventTypesReader = () => Promise<readonly string[] | undefined>;

export type IngestResult =
  | { status: "applied"; event_id: string; event_type: string; tables_written: string[] }
  | { status: "duplicate"; event_id: string }
  | { status: "ignored"; reason: string }
  | { status: "dropped"; event_type: string };

function parseBody(delivery: IngestDelivery): Record<string, unknown> | null {
  if (delivery.json !== null && typeof delivery.json === "object" && !Array.isArray(delivery.json)) {
    return delivery.json as Record<string, unknown>;
  }
  try {
    const parsed: unknown = JSON.parse(delivery.body);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through: a signed body that is not a JSON object is acknowledged and ignored
  }
  return null;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * The first row whose every filter column strictly equals the requested value, else null.
 *
 * Tolerates a gateway that ignores the filter (it can only miss a duplicate, never invent one); a missed duplicate is
 * harmless because entity upserts are idempotent. A decision must never rest on `rows.length > 0` or `rows[0]` alone.
 */
export function rowWithKey(
  rows: Array<Record<string, unknown>>,
  filter: Record<string, unknown>,
): Record<string, unknown> | null {
  const entries = Object.entries(filter);
  return rows.find((r) => entries.every(([k, v]) => r[k] === v)) ?? null;
}

/**
 * The person a subscription, invoice or payment intent belongs to, as an email. The object's own email field when Stripe
 * returns one, else the email of the `stripe_customers` row this extension already holds for that customer. When neither
 * exists the row keeps no person at all: no email and no `cus_*` id (`customer_id` is then the empty string).
 */
async function personOf(
  tables: IngestTables,
  account: string,
  customerId: string,
  direct: string | null,
): Promise<{ email: string | null; customerId: string }> {
  if (customerId === "") return { email: null, customerId: "" };
  let email = direct;
  if (email === null) {
    const key = { connected_account: account, customer_id: customerId };
    const found = await tables.query("stripe_customers", key, { limit: 1 });
    email = normaliseEmail(rowWithKey(found.rows, key)?.["email"]);
  }
  return email === null ? { email: null, customerId: "" } : { email, customerId };
}

export async function ingestDelivery(
  delivery: IngestDelivery,
  tables: IngestTables,
  nowMs: number = Date.now(),
): Promise<IngestResult> {
  const body = parseBody(delivery);
  if (body === null) return { status: "ignored", reason: "body is not a JSON object" };

  const normalised = normaliseWebhook(body);
  const eventId = normalised.eventId !== "" ? normalised.eventId : delivery.deliveryId;
  if (eventId === "") return { status: "ignored", reason: "no event id and no delivery id" };
  const event: NormalisedEvent = { ...normalised, eventId, receivedAtMs: nowMs };

  const lookup = { event_id: eventId };
  const seen = await tables.query("stripe_events", lookup, { limit: 1 });
  if (rowWithKey(seen.rows, lookup) !== null) return { status: "duplicate", event_id: eventId };

  const written: string[] = [];
  const stamp = iso(nowMs);

  const customer = extractCustomerRow(event);
  if (customer !== null && customer.customerId !== "") {
    await tables.upsert(
      "stripe_customers",
      {
        connected_account: customer.connectedAccountId,
        customer_id: customer.customerId,
        email: customer.email,
        name: customer.name,
        livemode: customer.livemode,
        default_currency: customer.defaultCurrency,
        delinquent: customer.delinquent,
        created_at_stripe: customer.createdAtStripe,
        last_event_at: stamp,
      },
      { conflictTarget: ["connected_account", "customer_id"] },
    );
    written.push("stripe_customers");
  }

  const subscription = extractSubscriptionRow(event);
  if (subscription !== null && subscription.subscriptionId !== "") {
    const who = await personOf(tables, subscription.connectedAccountId, subscription.customerId, null);
    await tables.upsert(
      "stripe_subscriptions",
      {
        connected_account: subscription.connectedAccountId,
        subscription_id: subscription.subscriptionId,
        customer_id: who.customerId,
        email: who.email,
        status: subscription.status,
        current_period_start: subscription.currentPeriodStart,
        current_period_end: subscription.currentPeriodEnd,
        cancel_at_period_end: subscription.cancelAtPeriodEnd,
        collection_method: subscription.collectionMethod,
        livemode: subscription.livemode,
        created_at_stripe: subscription.createdAtStripe,
        last_event_at: stamp,
      },
      { conflictTarget: ["connected_account", "subscription_id"] },
    );
    written.push("stripe_subscriptions");
  }

  const invoice = extractInvoiceRow(event);
  if (invoice !== null && invoice.invoiceId !== "") {
    const who = await personOf(tables, invoice.connectedAccountId, invoice.customerId, invoice.email);
    await tables.upsert(
      "stripe_invoices",
      {
        connected_account: invoice.connectedAccountId,
        invoice_id: invoice.invoiceId,
        customer_id: who.customerId,
        email: who.email,
        subscription_id: invoice.subscriptionId,
        status: invoice.status,
        amount_due: invoice.amountDue,
        amount_paid: invoice.amountPaid,
        amount_remaining: invoice.amountRemaining,
        currency: invoice.currency,
        hosted_invoice_url: invoice.hostedInvoiceUrl,
        livemode: invoice.livemode,
        created_at_stripe: invoice.createdAtStripe,
        last_event_at: stamp,
      },
      { conflictTarget: ["connected_account", "invoice_id"] },
    );
    written.push("stripe_invoices");
  }

  const paymentIntent = extractPaymentIntentRow(event);
  if (paymentIntent !== null && paymentIntent.paymentIntentId !== "") {
    const who = await personOf(tables, paymentIntent.connectedAccountId, paymentIntent.customerId, paymentIntent.email);
    await tables.upsert(
      "stripe_payment_intents",
      {
        connected_account: paymentIntent.connectedAccountId,
        payment_intent_id: paymentIntent.paymentIntentId,
        customer_id: who.customerId,
        email: who.email,
        status: paymentIntent.status,
        amount: paymentIntent.amount,
        amount_received: paymentIntent.amountReceived,
        currency: paymentIntent.currency,
        payment_method_types: paymentIntent.paymentMethodTypes,
        livemode: paymentIntent.livemode,
        created_at_stripe: paymentIntent.createdAtStripe,
        last_event_at: stamp,
      },
      { conflictTarget: ["connected_account", "payment_intent_id"] },
    );
    written.push("stripe_payment_intents");
  }

  // The sync-state row goes just before the ledger row, so a failure here leaves no ledger row and the retry re-applies it.
  // A delivery that names no account is the platform's own (`direct`), so its row is keyed on that constant.
  await tables.upsert(
    "stripe_sync_state",
    { connected_account: event.connectedAccountId, last_event_id: eventId, last_event_received: stamp },
    { conflictTarget: ["connected_account"] },
  );
  written.push("stripe_sync_state");

  // The ledger row is the dedupe marker and goes last.
  await tables.upsert(
    "stripe_events",
    {
      event_id: eventId,
      event_type: event.eventType,
      connected_account: event.connectedAccountId,
      livemode: event.livemode,
      payload: ledgerPayload(event.payload),
      received_at: stamp,
    },
    { conflictTarget: ["event_id"] },
  );
  written.push("stripe_events");

  return { status: "applied", event_id: eventId, event_type: event.eventType, tables_written: written };
}

/**
 * What the dedupe ledger keeps of an event: ids and types only, never the body. The body holds the customer's email
 * and name (and, for charge.*, card and billing details), and the ledger is plain operational storage with no
 * retention. The tables that need a field (stripe_customers and the others) keep that field themselves.
 */
export function ledgerPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const data = payload["data"];
  const object = data !== null && typeof data === "object" ? (data as Record<string, unknown>)["object"] : undefined;
  const o = object !== null && typeof object === "object" ? (object as Record<string, unknown>) : {};
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return {
    id: str(payload["id"]),
    type: str(payload["type"]),
    object: str(o["object"]),
    object_id: str(o["id"]),
  };
}


/**
 * `ingestDelivery` behind the install's `enabled_event_types` setting. The gateway has already verified the signature; this
 * function holds no secret. An event type that is not listed is acknowledged and dropped: nothing is written to any table
 * except the integer count in `stripe_dropped_counts`, one row per type (`other` for a type outside the fourteen). The type is
 * the signed body's `type`. When the setting cannot be read this throws before anything is written, so the gateway retries.
 */
export async function ingestWithSettings(
  delivery: IngestDelivery,
  tables: IngestTables,
  readEnabled: EnabledEventTypesReader,
  nowMs: number = Date.now(),
): Promise<IngestResult> {
  const enabled = await readEnabled();
  if (enabled === undefined) throw new Error("settings_unavailable: the install settings could not be read; the delivery was not recorded");
  const body = parseBody(delivery);
  const label = body !== null && typeof body["type"] === "string" ? body["type"] : undefined;
  if (label !== undefined && enabled.includes(label)) return ingestDelivery(delivery, tables, nowMs);

  const key = label !== undefined && KNOWN_EVENT_TYPES.has(label) ? label : OTHER_EVENT_KEY;
  const { rows } = await tables.query(DROPPED_TABLE, { event_type: key }, { limit: 1 });
  const row = rowWithKey(rows, { event_type: key });
  const before = row === null ? 0 : Number(row["count"]);
  await tables.upsert(DROPPED_TABLE, { event_type: key, count: (Number.isInteger(before) && before >= 0 ? before : 0) + 1 }, { conflictTarget: ["event_type"] });
  return { status: "dropped", event_type: key };
}
