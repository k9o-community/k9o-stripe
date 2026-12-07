# Stripe

Stripe receives events from Stripe and keeps them in your project: a ledger of event ids and types, plus one table each for customers, subscriptions, invoices and payment intents. The platform gateway verifies the `Stripe-Signature` header before the extension sees a delivery, so the extension holds no signing secret. Operators can also create a customer, create a payment intent and cancel a subscription: one Stripe call each, through the platform's credential egress with a restricted key you bind to the install. There is no Connect.

This page is for an evaluator deciding whether the extension fits and an integrator installing it. The [usage guide](usage-guide.md) is for integrators; the [API reference](api-reference.md) and sections 7 to 9 are for operators.

## Contents

1. [Quick start](#1-quick-start)
2. [What it does and does not do](#2-what-it-does-and-does-not-do)
3. [Requirements](#3-requirements)
4. [Install and configure](#4-install-and-configure)
5. [Troubleshooting](#5-troubleshooting)
6. [What it stores and where it sends data](#6-what-it-stores-and-where-it-sends-data)
7. [Limits](#7-limits)
8. [Placeholders](#8-placeholders)
9. [Where to go next](#9-where-to-go-next)

## 1. Quick start

1. Install Stripe in the project. Receiving events needs no key ([section 3](#3-requirements)).
2. Point a Stripe webhook endpoint at the extension's webhook URL for your project and select the 14 event types ([section 4](#4-install-and-configure)).
3. Install the client: `npm install @k9o/core`.
4. Create a customer, and read the sync state of the account once Stripe has sent an event. The calls need the project roles in [section 3](#3-requirements).

`snippets/illustrative/quick-start.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const stripe = k9o.extensions.get("stripe");

try {
  // Create a customer. Repeat the same idempotency_key to retry the same operation; use a new one for a new customer.
  const customer = await stripe.customers.create({
    body: {
      email: "<customer-email>",
      name: "<customer-name>",
      idempotency_key: "<idempotency-key>",
    },
  });
  console.log(`Created ${customer.id} (livemode ${customer.livemode})`);

  // Read the sync state of one Stripe account from your project's tables. No Stripe call is made.
  const state = await stripe.sync.status({ query: { accountId: "<stripe-account-id>" } });
  console.log(`${state.customer_count} customers, ${state.active_subscription_count} active subscriptions`);
  for (const entry of state.per_event_type) {
    console.log(`${entry.event_type}: ${entry.events_consumed}`);
  }
} catch (error) {
  // A refused call, for example credential_not_bound, or not_found for an account with no events, rejects.
  console.log(`Stripe call refused: ${error instanceof Error ? error.message : error}`);
}
```

A `200` answer carries `stripe_user_id`, `livemode`, `customer_count`, `active_subscription_count`, `open_invoice_count`, `dispute_count`, `refund_count_24h` and `per_event_type` (an array of `{ event_type, events_consumed, last_event_at? }`); the full list is in the [API reference](api-reference.md#2-routes-and-webhooks). A `404 not_found` means no delivery naming that account has been applied yet. To make the Stripe calls and follow the data from end to end, see the [usage guide](usage-guide.md); the other examples are in [snippets/](snippets/). Placeholders are in [section 8](#8-placeholders).

## 2. What it does and does not do

It does:

- Accept verified Stripe webhook deliveries at the declared ingress path `/stripe`, and write each one to `stripe_events` and, by event type, to `stripe_customers`, `stripe_subscriptions`, `stripe_invoices` or `stripe_payment_intents`. The **Recorded event types** setting lists the types that are recorded; a delivery of any other type is acknowledged and counted in `stripe_dropped_counts`. A delivery updates its account's `stripe_sync_state` row; a delivery that names no account is the platform's own and is kept under the account key `direct`.
- Process a delivery once. The Stripe event `id` is the key; a redelivery is answered `duplicate` and changes nothing.
- Answer `GET /sync/status` for the Console with counts and events by type for one account.
- Make three Stripe calls for an operator with the project role `PROJECT_ADMIN`: `POST /customers`, `POST /payment-intents` and `POST /subscriptions/:subscription_id/cancel`. Every request carries a pinned `Stripe-Version`. Every POST needs an `idempotency_key` you choose.
- Keep the two routes that touch money, payment intents and subscription cancel, off until the install turns on **Payment calls**. Creating a payment intent never confirms it and never charges anyone; the customer's own client confirms it.

It does not:

- Use Stripe Connect, back-fill history or refresh tokens. The extension holds no Stripe credential.
- Review payments: they are not reviewed by the platform's review gate.
- Accept `confirm`, `payment_method` or `off_session` on a payment intent, or a `Stripe-Account` header.
- Store the Stripe event body. The ledger keeps the event id, type, object kind and object id only.
- Order events. Stripe does not order deliveries and a row is overwritten by the last delivery applied, so a late older event can replace newer state until the next event for that object.
- Track disputes or payouts: `dispute_count` is counted from ledger types starting `charge.dispute`, which no subscribed event produces, and `payout_state_pending` and `lag_events` are always `0`.

## 3. Requirements

| Need | Detail |
|---|---|
| Webhook endpoint | A Stripe webhook endpoint that sends the 14 event types in [section 4](#4-install-and-configure) to the extension's webhook URL, signed with scheme `stripe-v1`. The gateway checks the signature against the signing secret registered for the project. |
| Roles | `PROJECT_VIEWER` or higher to read the sync state (`GET /sync/status`); `PROJECT_ADMIN` for the three Stripe routes. |
| Client | `@k9o/core`, which the Quick start example and the table read in the usage guide import. |
| Stripe key (Stripe routes only) | A Stripe restricted key (`rk_` prefix, never a secret key with the `sk_` prefix) bound to the install in the Console on the `stripe-api` role, with write permission for Customers, PaymentIntents and Subscriptions. Check the permission names in the Stripe Dashboard when you create the key. |
| Permissions the manifest requests | Subscribe to the 14 `stripe.*` webhook events; send through the `stripe-api` credential; read, write and change the schema of the extension's own tables. |

## 4. Install and configure

Enabling the extension creates the eight tables from its migrations. Four settings are read on every call from the install's own settings. Each is protected: a change needs a fresh step-up. A setting that is missing, out of range or unreadable refuses the call; there is no fallback to the default.

| Setting (label) | Key | Type | Default | Range | Effect |
|---|---|---|---|---|---|
| Payment calls | `payments_outbound_enabled` | boolean | `false` | | When off, `POST /payment-intents` and `POST /subscriptions/:subscription_id/cancel` refuse before anything is sent to Stripe. Creating a customer is not affected. |
| Largest payment amount | `payments_max_amount_minor_units` | integer | `100000` | 1 to 99999999 | The largest payment-intent amount, in the smallest unit of its currency. |
| Stripe calls per minute | `outbound_api_rate_limit_per_minute` | integer | `60` | 1 to 100000, or `-1` for no limit | Calls over the limit are refused without being sent. |
| Recorded event types | `enabled_event_types` | list of string | all 14 | the 14 types, each written with an underscore for every dot (`customer_created` is `customer.created`) | A delivery of a type not in the list is acknowledged and counted, and nothing is stored. |

The 14 event types: `customer.created`, `customer.updated`, `customer.deleted`; `customer.subscription.created`, `.updated`, `.deleted`; `invoice.created`, `.finalized`, `.payment_succeeded`, `.payment_failed`; `payment_intent.succeeded`, `.payment_failed`; `charge.succeeded`, `.refunded`.

To receive events, create the webhook endpoint in Stripe and select the types you want recorded. To use the Stripe routes, bind the restricted key on the `stripe-api` role and turn on **Payment calls** for the two money routes. Every setting is in the [API reference](api-reference.md#5-settings).

## 5. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| No rows after Stripe sends events | The gateway rejected the signature, or the webhook URL in Stripe is wrong. Neither is visible to the extension. | Check the endpoint's delivery log in the Stripe Dashboard and its URL and signing secret. |
| `404 not_found` from `/sync/status` | No delivery with that account id has been applied. | Send an event for the account; check `accountId`. |
| `403 K9O_FEATURE_DISABLED` | **Payment calls** is off, or its setting cannot be read. | Turn it on in the install settings. |
| `409 K9O_STATE_CONFLICT`, reason `credential_not_bound` | No restricted key is bound on the `stripe-api` role. | Bind one in the Console. |
| `409 K9O_STATE_CONFLICT`, reason `request_in_progress` | A request with the same `idempotency_key` is still running. | Wait and repeat it unchanged. |
| `429 K9O_RATE_LIMITED` | The install's per-minute ceiling is reached. | Wait for the next minute or raise **Stripe calls per minute**. |
| `502 K9O_UPSTREAM_UNAVAILABLE` with `context.outcome` `unknown` | Stripe or the network failed; the call may have taken effect. | Repeat a POST with the same `idempotency_key`. |
| `event_type` is `unknown` in the ledger | The type is not one of the 14 the extension names. | Expected; no entity row is written. |
| A row shows older state than Stripe | Deliveries are applied in arrival order and the last one wins. | The next event for that object corrects it. |
| Counts stop at 10,000 | Page cap of the status route. | Count in your own query. |

## 6. What it stores and where it sends data

**Stores**, in eight tables of your project: the ledger (`stripe_events`), customers (email and name included), subscriptions, invoices (with the hosted invoice URL), payment intents, per-account sync state, and two counter tables with no personal data (`stripe_rate_counters`, `stripe_dropped_counts`). Subscriptions, invoices and payment intents carry the customer's email (lower-cased) and the Stripe customer id only when an email is known for that customer. Entity rows stay until the extension is removed or you delete them; no retention job exists. The ledger keeps ids and types only. No token, key, signing secret or card data is stored.

**Sends**: each Stripe route sends one request to `api.stripe.com` through the platform, built only from the fields the route lists. Allow that host if your deployment restricts outbound traffic. A customer create sends the email, name and metadata you give it. The answer carries no email, name or metadata, and never a client secret. Nothing is sent to any other host. Receiving events sends nothing out.

## 7. Limits

| Limit | Value |
|---|---|
| Rows read per page by the status route | 1,000 |
| Pages per count | 10, so counts are exact to 10,000 rows per table and account |
| Redelivery window | none; any later delivery of a ledgered event id is a duplicate |
| Idempotency key | 16 to 64 characters, required on every POST |
| Payment-intent amount | 1 to the **Largest payment amount** setting (default 100000, at most 99999999); nine currencies: `usd`, `eur`, `gbp`, `cad`, `aud`, `chf`, `sek`, `nok`, `dkk` |
| Customer metadata | at most 10 keys, values at most 500 characters, 4 KB in all |
| Stripe calls | 60 a minute by default (setting, 1 to 100000 or -1 for none) |
| Request body | 1 MiB |

## 8. Placeholders

| Placeholder | Stands for | Where to find it |
|---|---|---|
| `<stripe-account-id>` | A Stripe account id, `acct_` followed by characters. Leave `accountId` out for the platform's own account (`direct`). | The `account` field of a delivery, or the Stripe Dashboard. |
| `<gateway-url>` | The base URL of the project's gateway. | Your deployment's API host. |
| `<operator-token>` | An operator's token (a JWT): the access token from a Console sign-in or from CLI device login. | Your sign-in. |
| `<org-slug>`, `<project-slug>` | The slugs of your organization and project. | Your project's settings in the Console. |
| `K9O_API_KEY` | The environment variable that holds your project API key. | Created by a project administrator in the Console. |
| `<idempotency-key>` | A string you choose, 16 to 64 characters of letters, digits, dot, underscore, colon or hyphen. Repeat it unchanged to retry. | You generate it, one per operation. |
| `<customer-email>`, `<customer-name>` | The email and name for a new Stripe customer. | Your own records. |
| `<subscription-id>` | A Stripe subscription id, `sub_` followed by 8 to 64 letters or digits. | `stripe_subscriptions.subscription_id`. |

## 9. Where to go next

- [Usage guide](usage-guide.md): receive events, read the sync state, read the tables, make the Stripe calls, follow the data from end to end, change a setting, rotate the key, stop and remove the data.
- [API reference](api-reference.md): every route, table, setting, event and error.
- [Snippets](snippets/): illustrative calls in `snippets/illustrative/`.
