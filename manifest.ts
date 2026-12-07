/**
 * stripe: Stripe webhooks in, and a closed set of Stripe API calls out.
 *
 * Inbound: the platform gateway verifies the `Stripe-Signature` header (scheme `stripe-v1`) and the extension records customers,
 * subscriptions, invoices and payment intents in the project's own tables, with an event ledger of ids and types. The install's
 * `enabled_event_types` setting decides which event types are recorded; the others are acknowledged and counted.
 *
 * Outbound: three operator routes, each one Stripe call through the platform's egress on the `stripe-api` role: create a
 * customer, create a payment intent, cancel a subscription. The credential is a restricted key the operator binds to the
 * install in the Console; the platform adds it and the extension holds none. There is no Connect. The two routes that touch
 * money are off until `payments_outbound_enabled` is turned on.
 *
 * Schema (k9o_<proj_id>_ext_stripe):
 *   - stripe_events: raw event ledger (ids and types only)
 *   - stripe_customers, stripe_subscriptions, stripe_invoices, stripe_payment_intents: the recorded entities
 *   - stripe_sync_state: per-account last-event id and time (`direct` for the platform's own account)
 *   - stripe_rate_counters: calls made in a minute, for `outbound_api_rate_limit_per_minute`
 *   - stripe_dropped_counts: one integer per event type that was acknowledged and dropped
 *
 * Error codes: STRIPE_* for the extension's own, K9O_* where the platform's meaning applies.
 */

import type { Manifest, WebhookIngressDeclaration } from "@k9o/extension-manifest";
import { MANIFEST_VERSION_V2_LAUNCH } from "@k9o/extension-manifest";

type StripeManifest = Omit<Manifest, "requires"> & {
  readonly requires: ReadonlyArray<{
    readonly role: string;
    readonly shape: "bearer";
    readonly issuer: "stripe";
    readonly destination_hosts: readonly string[];
  }>;
  readonly webhook_ingress?: readonly WebhookIngressDeclaration[];
};

export const STRIPE_ROLE = "stripe-api";

export const manifest: StripeManifest = {
  manifest_version: MANIFEST_VERSION_V2_LAUNCH,
  slug: "stripe",
  name: "Stripe",
  version: "1.5.3",
  publisher: {
    name: "Kilimanjaro",
    url: "https://kilimanjaro.dev"
  },
  description:
    "Records Stripe customers, subscriptions, invoices and payment intents from webhook deliveries in your project's own tables, and gives operators three Stripe calls: create a customer, create a payment intent and cancel a subscription.",

  // A Stripe restricted key (`rk_`), bound to the install by the operator in the Console (the issuer registry lists `bearer` as the
  // only shape for issuer `stripe`). Core holds it and adds it to each request; the extension names the request url and sets no
  // credential header.
  requires: [{ role: STRIPE_ROLE, shape: "bearer", issuer: "stripe", destination_hosts: ["api.stripe.com"] }],

  // Read per call from this install's own settings (`GET /config`); a setting that cannot be read refuses the call.
  install_config: [
    {
      key: "payments_outbound_enabled",
      label: "Payment calls",
      description: "Allow operators to create payment intents and cancel subscriptions through this extension. Off by default; while it is off, those two routes refuse before anything is sent to Stripe. Creating a customer is not affected.",
      type: "boolean",
      default: false,
      protected: true,
    },
    {
      key: "payments_max_amount_minor_units",
      label: "Largest payment amount",
      description: "The largest amount a payment intent may name, in the smallest unit of its currency (for a two-decimal currency, 100000 is 1000.00). A larger amount is refused before anything is sent to Stripe.",
      type: "integer",
      default: 100000,
      min: 1,
      max: 99999999,
      protected: true,
    },
    {
      key: "outbound_api_rate_limit_per_minute",
      label: "Stripe calls per minute",
      description: "The most Stripe calls this install makes in one minute. Calls over the limit are refused without being sent. -1 turns the limit off.",
      type: "integer",
      default: 60,
      min: 1,
      max: 100000,
      sentinels: [-1],
      protected: true,
    },
    {
      key: "enabled_event_types",
      label: "Recorded event types",
      description: "The Stripe event types this extension records, written with an underscore for each dot (customer_created is customer.created). A delivery of any other type is acknowledged and counted, and nothing is stored.",
      type: "list",
      default: [
        "customer_created", "customer_updated", "customer_deleted",
        "customer_subscription_created", "customer_subscription_updated", "customer_subscription_deleted",
        "invoice_created", "invoice_finalized", "invoice_payment_succeeded", "invoice_payment_failed",
        "payment_intent_succeeded", "payment_intent_payment_failed",
        "charge_succeeded", "charge_refunded",
      ],
      values: [
        "customer_created", "customer_updated", "customer_deleted",
        "customer_subscription_created", "customer_subscription_updated", "customer_subscription_deleted",
        "invoice_created", "invoice_finalized", "invoice_payment_succeeded", "invoice_payment_failed",
        "payment_intent_succeeded", "payment_intent_payment_failed",
        "charge_succeeded", "charge_refunded",
      ],
      value_labels: {
        customer_created: "New customers",
        customer_updated: "Customer details changed",
        customer_deleted: "Customers deleted",
        customer_subscription_created: "New subscriptions",
        customer_subscription_updated: "Subscription changes",
        customer_subscription_deleted: "Subscriptions cancelled",
        invoice_created: "Invoices drafted",
        invoice_finalized: "Invoices finalized",
        invoice_payment_succeeded: "Invoices paid",
        invoice_payment_failed: "Invoice payments failed",
        payment_intent_succeeded: "Payments completed",
        payment_intent_payment_failed: "Payments failed",
        charge_succeeded: "Successful charges",
        charge_refunded: "Charges refunded",
      },
      max_items: 14,
      protected: true,
    },
  ],

  permissions: [
    // The outbound calls: core adds the credential and checks the destination.
    { domain: "egress", action: "authenticated_send", qualifier: [STRIPE_ROLE] },
    {
      domain: "webhooks",
      action: "subscribe",
      qualifier: [
        "stripe.customer.created",
        "stripe.customer.updated",
        "stripe.customer.deleted",
        "stripe.customer.subscription.created",
        "stripe.customer.subscription.updated",
        "stripe.customer.subscription.deleted",
        "stripe.invoice.created",
        "stripe.invoice.finalized",
        "stripe.invoice.payment_succeeded",
        "stripe.invoice.payment_failed",
        "stripe.payment_intent.succeeded",
        "stripe.payment_intent.payment_failed",
        "stripe.charge.succeeded",
        "stripe.charge.refunded",
      ],
    },
    { domain: "tables", action: "read", qualifier: "_self" },
    { domain: "tables", action: "write", qualifier: "_self" },
    { domain: "tables", action: "schema", qualifier: "_self" },
  ],
  external_endpoints: [
    {
      method: "GET",
      path: "/sync/status",
      auth: "operator-jwt",
      min_role: "PROJECT_VIEWER",
      description: "Sync state of one Stripe account for the Console dashboard: counts, events by type. Without accountId it reads the platform's own account (`direct`). Makes no Stripe call.",
    },
    {
      method: "POST",
      path: "/customers",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Create a customer from an optional email, name and metadata, with a required idempotencyKey. One Stripe call.",
    },
    {
      method: "POST",
      path: "/payment-intents",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Create an unconfirmed payment intent from an amount in minor units, a currency and an optional customerId, with a required idempotencyKey. Never confirms it and charges no one. Refused when the Payment calls setting is off. One Stripe call.",
    },
    {
      method: "POST",
      path: "/subscriptions/:subscription_id/cancel",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Cancel a subscription immediately; this cannot be undone here. Refused when the Payment calls setting is off. One Stripe call.",
    },
  ],
  surfaces: {
    // Console UI surfaces:
    //   /extensions-admin/stripe/install                   → InstallWizard (Architect)
    //   /extensions-admin/stripe/accounts/:account_id/state → SyncStateDashboard (Architect+Scout)
    // The Console frames one page for both routes (`bun run build:iframe` → static/iframe/console/); it picks the view from the path.
    console: {
      routes: [
        "/extensions-admin/stripe/install",
        "/extensions-admin/stripe/accounts/:account_id/state",
      ],
      bundle: "./dist/console.js",
      iframe_path: "iframe/console/index.html",
    },
    // `function` names the sandbox function that hosts the webhook frame.
    runtime_api: { spec: "./openapi.yaml", function: "host" },
    background_logic: {
      runtime_tier: "wasm",
      functions: [
        {
          name: "host",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "function/main.ts",
          description: "Hosts the verified Stripe webhook frame; stateless, writes stripe_* tables.",
        },
      ],
    },
  },


  // Webhook ingress: the platform gateway verifies the stripe-v1 signature
  // BEFORE dispatch; the extension verifies nothing and
  // reads no signing secret. No `hooks` declared. The official validator
  // requires surfaces.runtime_api.function when webhook_ingress is declared;
  // `host` below is that function (packaged image pending the signing chain).
  webhook_ingress: [
    {
      path: "/stripe",
      signature_scheme: "stripe-v1",
      signature_header: "Stripe-Signature",
      signing_secret_ref: "kibo://webhook-secrets/stripe",
      // No replay_protection_window_secs: it is honoured only with a timestamp_header, and Stripe carries its timestamp
      // inside Stripe-Signature, which the stripe-v1 routine checks at the gateway. The validator refuses the pair.
      enabled: true,
    },
  ] satisfies readonly WebhookIngressDeclaration[],

  schema: {
    tables: [
      "stripe_events",
      "stripe_customers",
      "stripe_subscriptions",
      "stripe_invoices",
      "stripe_payment_intents",
      "stripe_sync_state",
      "stripe_rate_counters",
      "stripe_dropped_counts",
    ],
    migrations: "./migrations/",
  },
  // Personal data, one entry per table. A `contact` subject is an email column. Every person table is keyed by
  // the email (trimmed, lower-cased); Stripe's customer id (`cus_...`) is an identifier column, kept only on a row whose email is known.
  personal_data: [
    {
      table: "stripe_customers",
      subject_kind: "contact",
      subject_column: "email",
      columns: [
        { name: "email", class: "contact" },
        { name: "name", class: "identifier" },
        { name: "customer_id", class: "identifier" },
      ],
    },
    {
      table: "stripe_subscriptions",
      subject_kind: "contact",
      subject_column: "email",
      columns: [
        { name: "email", class: "contact" },
        { name: "customer_id", class: "identifier" },
      ],
    },
    {
      table: "stripe_invoices",
      subject_kind: "contact",
      subject_column: "email",
      columns: [
        { name: "email", class: "contact" },
        { name: "customer_id", class: "identifier" },
        { name: "amount_due", class: "financial" },
        { name: "amount_paid", class: "financial" },
        { name: "amount_remaining", class: "financial" },
        { name: "hosted_invoice_url", class: "financial" },
      ],
    },
    {
      table: "stripe_payment_intents",
      subject_kind: "contact",
      subject_column: "email",
      columns: [
        { name: "email", class: "contact" },
        { name: "customer_id", class: "identifier" },
        { name: "amount", class: "financial" },
        { name: "amount_received", class: "financial" },
        { name: "payment_method_types", class: "financial" },
      ],
    },
    // The ledger keeps ids and types only (ledgerPayload), never the body.
    {
      table: "stripe_events",
      no_personal_data: true,
      reviewed_columns: [{ name: "payload", reason: "Ids and event type only (ledgerPayload): event id, type, object kind and object id. No body, no email, no name." }],
    },
    { table: "stripe_sync_state", no_personal_data: true },
    { table: "stripe_rate_counters", no_personal_data: true },
    { table: "stripe_dropped_counts", no_personal_data: true },
  ],
  // No pricing block: this connector is free. A flat_rate must be greater than zero, so no $0 entry is declared.
  attribution: {
    built_by: "Kilimanjaro",
  },

  listing: {
    tagline: "Stripe webhook events recorded in your project tables.",
    documentation_url: "https://github.com/k9o-community/k9o-stripe/docs/",
    description: `**Records Stripe webhook deliveries in your project, and makes three Stripe calls for operators.** The platform gateway verifies each delivery's \`Stripe-Signature\` before this extension sees it. Verified deliveries are recorded in your project's own tables: \`stripe_customers\`, \`stripe_subscriptions\`, \`stripe_invoices\` and \`stripe_payment_intents\`, plus a \`stripe_events\` ledger of event ids and types used to drop duplicates. The **Recorded event types** setting lists the event types that are recorded (all fourteen by default); a delivery of any other type is acknowledged and counted, and nothing is stored for it. A delivery that names no account is the platform's own and is kept under the account key \`direct\`.

Operators with the project role PROJECT_ADMIN can create a customer, create a payment intent and cancel a subscription. Each route makes one Stripe call through the platform's credential egress, with the \`stripe-api\` key you bind to the install in the Console; this extension never holds it. Bind a restricted key (\`rk_\`), never a secret key (\`sk_\`), with write permission for Customers, PaymentIntents and Subscriptions. There is no Connect. Every create route needs an \`idempotencyKey\` that you choose and repeat unchanged to retry safely.

Creating a payment intent never confirms it and never charges anyone: the customer's own client confirms it. The two routes that touch money, payment intents and subscription cancel, are off until you turn on **Payment calls**; **Largest payment amount** (100000 minor units by default) bounds each intent, and **Stripe calls per minute** (60 by default, -1 for no limit) caps what this install sends. Payments are not reviewed by the platform's review gate. Cancelling a subscription is immediate. An answer carries ids, status, amount, currency, livemode and times only, never a client secret, email, name or metadata.

The one read-only route, \`GET /sync/status\`, reads your project's tables and makes no Stripe call.`,
    categories_secondary: ["payments", "webhooks"],
    keywords: ["stripe", "webhooks", "payments", "subscriptions", "invoices"],
    // app_icon_url, banner_url and preview_urls are not declared: the validator requires an https:// URL and the
    // `/brand/extensions/stripe/...` paths are not one. Declare them with the real asset host once it exists.
  },
};
