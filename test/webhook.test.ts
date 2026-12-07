import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";
import { STRIPE_ERROR_CODE, STRIPE_ERROR_HTTP_STATUS } from "../src/errors.ts";
import {
  DIRECT_ACCOUNT,
  extractCustomerRow,
  extractSubscriptionRow,
  extractInvoiceRow,
  extractPaymentIntentRow,
  normaliseWebhook,
  type NormalisedEvent,
} from "../src/webhook.ts";


// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

describe("k9o-stripe manifest", () => {
  test("slug is 'stripe'", () => {
    expect(manifest.slug).toBe("stripe");
  });

  test("attribution.built_by is 'kilimanjaro'", () => {
    expect(manifest.attribution?.built_by).toBe("Kilimanjaro");
    expect(manifest.attribution?.trailblazer).toBeUndefined();
  });

  test("declares schema with 8 owned tables", () => {
    expect(manifest.schema?.tables).toHaveLength(8);
    expect(manifest.schema?.tables).toContain("stripe_events");
    expect(manifest.schema?.tables).toContain("stripe_customers");
    expect(manifest.schema?.tables).toContain("stripe_subscriptions");
    expect(manifest.schema?.tables).toContain("stripe_invoices");
    expect(manifest.schema?.tables).toContain("stripe_payment_intents");
    expect(manifest.schema?.tables).toContain("stripe_sync_state");
  });

  test("declares webhook subscribe for customer / subscription / invoice / payment_intent / charge", () => {
    const webhookPerm = manifest.permissions.find((p) => p.domain === "webhooks");
    expect(webhookPerm?.qualifier).toContain("stripe.customer.subscription.created");
    expect(webhookPerm?.qualifier).toContain("stripe.invoice.payment_succeeded");
    expect(webhookPerm?.qualifier).toContain("stripe.payment_intent.succeeded");
    expect(webhookPerm?.qualifier).toContain("stripe.charge.refunded");
  });

  test("declares tables schema, and does not request tables create", () => {
    const create = manifest.permissions.find((p) => p.domain === "tables" && p.action === "create");
    const schema = manifest.permissions.find((p) => p.domain === "tables" && p.action === "schema");
    expect(create).toBeUndefined();
    expect(schema).toBeDefined();
  });

  test("free connector: no pricing block, no consumption_reward, no consumption-based field anywhere in the manifest", () => {
    expect(manifest.pricing).toBeUndefined();
    const json = JSON.stringify(manifest);
    expect(json).not.toContain("consumption_reward");
    expect(json).not.toContain("consumption_attribution");
  });

  test("surfaces.console declares InstallWizard + SyncStateDashboard routes", () => {
    const console = manifest.surfaces?.console;
    expect(console).not.toBeNull();
    expect(console?.routes).toContain("/extensions-admin/stripe/install");
    expect(console?.routes).toContain("/extensions-admin/stripe/accounts/:account_id/state");
    expect(console?.bundle).toBe("./dist/console.js");
    expect(manifest.surfaces?.background_logic?.runtime_tier).toBe("wasm");
  });

  test("declares the stripe-v1 webhook_ingress (gateway verifies) and no hooks", () => {
    const m = manifest as unknown as {
      webhook_ingress?: readonly {
        path: string;
        signature_scheme: string;
        signature_header: string;
        signing_secret_ref?: string;
        enabled: boolean;
      }[];
      hooks?: unknown;
    };
    expect(m.webhook_ingress).toHaveLength(1);
    const ing = m.webhook_ingress![0]!;
    expect(ing.signature_scheme).toBe("stripe-v1");
    expect(ing.signature_header).toBe("Stripe-Signature");
    expect(ing.path).toBe("/stripe");
    expect(ing.path).not.toBe("/webhook");
    expect(typeof ing.signing_secret_ref).toBe("string");
    expect(ing.signing_secret_ref!.length).toBeGreaterThan(0);
    expect(ing.enabled).toBe(true);
    expect(m.hooks).toBeUndefined();
  });

  test("declares the two outbound-counter tables and 8 owned tables", () => {
    expect(manifest.schema?.tables).toContain("stripe_rate_counters");
    expect(manifest.schema?.tables).toContain("stripe_dropped_counts");
  });

  test("hooks.monitor NOT declared", () => {
    expect((manifest.hooks as Record<string, unknown> | undefined)?.["monitor"]).toBeUndefined();
  });
});

describe("k9o-stripe error codes", () => {
  test("only the two codes the routes emit, each with its HTTP status", () => {
    expect(STRIPE_ERROR_CODE).toEqual({ API_RATE_LIMITED: "STRIPE_API_RATE_LIMITED", OBJECT_NOT_FOUND: "STRIPE_OBJECT_NOT_FOUND" });
    expect(STRIPE_ERROR_HTTP_STATUS).toEqual({ STRIPE_API_RATE_LIMITED: 503, STRIPE_OBJECT_NOT_FOUND: 404 });
  });
});

// ---------------------------------------------------------------------------
// Webhook normalisation + entity extraction (unit)
// ---------------------------------------------------------------------------

describe("k9o-stripe normaliseWebhook", () => {
  test("classifies customer.created and extracts top-level resource", () => {
    const ev = normaliseWebhook({
      id: "evt_001",
      type: "customer.created",
      account: "acct_test",
      livemode: false,
      data: { object: { id: "cus_001", email: "alice@example.com", name: "Alice", created: 1700000000, currency: "usd" } },
    });
    expect(ev.eventType).toBe("customer.created");
    expect(ev.eventId).toBe("evt_001");
    expect(ev.connectedAccountId).toBe("acct_test");
    expect(ev.livemode).toBe(false);
    expect(ev.resource["id"]).toBe("cus_001");
  });

  test("classifies unknown event types as 'unknown'", () => {
    const ev = normaliseWebhook({ id: "evt_x", type: "review.opened", data: { object: {} } });
    expect(ev.eventType).toBe("unknown");
  });

  test("extractCustomerRow returns row for customer.created (and null for subscription events)", () => {
    const ev: NormalisedEvent = {
      eventType: "customer.created",
      eventId: "evt_c1",
      connectedAccountId: "acct_x",
      livemode: true,
      payload: {},
      resource: { id: "cus_X", email: "bob@example.com", name: "Bob", created: 1700000000, currency: "eur", delinquent: true },
      receivedAtMs: 1700000005000,
    };
    const row = extractCustomerRow(ev);
    expect(row?.customerId).toBe("cus_X");
    expect(row?.defaultCurrency).toBe("eur");
    expect(row?.delinquent).toBe(true);

    const subEv = { ...ev, eventType: "customer.subscription.created" as const };
    expect(extractCustomerRow(subEv)).toBeNull();
  });

  test("extractSubscriptionRow captures period boundaries + cancel-at-period-end", () => {
    const ev: NormalisedEvent = {
      eventType: "customer.subscription.updated",
      eventId: "evt_s1",
      connectedAccountId: "acct_x",
      livemode: false,
      payload: {},
      resource: {
        id: "sub_001",
        customer: "cus_X",
        status: "active",
        current_period_start: 1700000000,
        current_period_end: 1702592000,
        cancel_at_period_end: true,
        collection_method: "charge_automatically",
        created: 1690000000,
      },
      receivedAtMs: 1700000005000,
    };
    const row = extractSubscriptionRow(ev);
    expect(row?.subscriptionId).toBe("sub_001");
    expect(row?.status).toBe("active");
    expect(row?.cancelAtPeriodEnd).toBe(true);
    expect(row?.currentPeriodEnd).toBe(1702592000);
  });

  test("extractInvoiceRow records amount-due / amount-paid in smallest currency unit + null subscription for one-off invoices", () => {
    const ev: NormalisedEvent = {
      eventType: "invoice.payment_succeeded",
      eventId: "evt_i1",
      connectedAccountId: "acct_x",
      livemode: true,
      payload: {},
      resource: {
        id: "in_001",
        customer: "cus_X",
        subscription: null,
        status: "paid",
        amount_due: 4999,
        amount_paid: 4999,
        amount_remaining: 0,
        currency: "usd",
        hosted_invoice_url: "https://invoice.stripe.com/i/x",
        created: 1700000000,
      },
      receivedAtMs: 1700000005000,
    };
    const row = extractInvoiceRow(ev);
    expect(row?.invoiceId).toBe("in_001");
    expect(row?.subscriptionId).toBeNull();
    expect(row?.amountPaid).toBe(4999);
    expect(row?.status).toBe("paid");
  });

  test("extractPaymentIntentRow captures payment_method_types array", () => {
    const ev: NormalisedEvent = {
      eventType: "payment_intent.succeeded",
      eventId: "evt_pi1",
      connectedAccountId: "acct_x",
      livemode: false,
      payload: {},
      resource: {
        id: "pi_001",
        customer: "cus_X",
        status: "succeeded",
        amount: 2500,
        amount_received: 2500,
        currency: "usd",
        payment_method_types: ["card", "us_bank_account"],
        created: 1700000000,
      },
      receivedAtMs: 1700000005000,
    };
    const row = extractPaymentIntentRow(ev);
    expect(row?.paymentIntentId).toBe("pi_001");
    expect(row?.paymentMethodTypes).toEqual(["card", "us_bank_account"]);
    expect(row?.amount).toBe(2500);
  });
});

describe("a delivery that names no account", () => {
  test("is keyed on the constant `direct`", () => {
    expect(DIRECT_ACCOUNT).toBe("direct");
    expect(normaliseWebhook({ id: "evt_d", type: "customer.created", data: { object: {} } }).connectedAccountId).toBe("direct");
    expect(normaliseWebhook({ id: "evt_d", type: "customer.created", account: "acct_1", data: { object: {} } }).connectedAccountId).toBe("acct_1");
  });

  test("account.application.deauthorized is no longer a known type", () => {
    expect(normaliseWebhook({ id: "evt_a", type: "account.application.deauthorized", data: { object: {} } }).eventType).toBe("unknown");
  });
});

describe("the declared webhook path", () => {
  test("function/main.ts registers the handler on the manifest's declared path, which is /stripe", () => {
    const fn = readFileSync(new URL("../function/main.ts", import.meta.url), "utf8");
    const declared = (manifest as unknown as { webhook_ingress: Array<{ path: string }> }).webhook_ingress[0]!.path;
    expect(declared).toBe("/stripe");
    expect(fn).toContain(`webhookIngress.handle("${declared}"`);
    expect(fn).not.toContain('webhookIngress.handle("/webhook"');
  });

  test("openapi.yaml serves the receiver at the declared path", () => {
    const spec = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
    expect(spec).toContain("\n  /stripe:\n");
    expect(spec).not.toContain("\n  /webhook:\n");
  });
});
