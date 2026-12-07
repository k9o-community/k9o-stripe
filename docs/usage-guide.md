# Stripe usage guide

For integrators and operators. Tasks, in the order you do them; each is a complete path from a project to a result you can check. The routes and tables are in the [API reference](api-reference.md); the placeholders are in the [README](README.md#8-placeholders). Calls to the extension need the project role `PROJECT_VIEWER` or higher to read, `PROJECT_ADMIN` for the Stripe routes. Snippets are in [snippets/](snippets/).

## Contents

1. [Receive Stripe events](#1-receive-stripe-events)
2. [Read the sync state of an account](#2-read-the-sync-state-of-an-account)
3. [Read the materialised tables](#3-read-the-materialised-tables)
4. [Create a customer, create a payment intent, cancel a subscription](#4-create-a-customer-create-a-payment-intent-cancel-a-subscription)
5. [Follow the data from end to end](#5-follow-the-data-from-end-to-end)
6. [Change a setting](#6-change-a-setting)
7. [Rotate the Stripe key](#7-rotate-the-stripe-key)
8. [Stop the extension and remove its data](#8-stop-the-extension-and-remove-its-data)

## 1. Receive Stripe events

**Goal**: have Stripe events stored in your project.

**Before you start**: the extension is enabled in the project, so its eight tables exist.

**Steps**

1. In Stripe, point a webhook endpoint at the extension's webhook URL for your project and select the 14 event types listed in the [API reference](api-reference.md#2-routes-and-webhooks).
2. Stripe signs each delivery. The gateway verifies `Stripe-Signature` (scheme `stripe-v1`) and drops a delivery that fails; the extension never sees it.
3. The extension reads the **Recorded event types** setting. A type that is not listed is acknowledged and counted in `stripe_dropped_counts`; nothing else is stored.
4. For a listed type it writes the entity row by event type, then the account's `stripe_sync_state` row, then the ledger row last.

**Check**: `stripe_events` holds a row with the event's `event_id` and `event_type`, and the matching entity table holds the object (`stripe_customers` for `customer.*`, `stripe_subscriptions` for `customer.subscription.*`, `stripe_invoices` for `invoice.*`, `stripe_payment_intents` for `payment_intent.*`). `charge.*` events are ledgered only.

**When it goes wrong**

- Nothing arrives: the gateway rejected the signature, or the webhook URL is wrong. Neither is visible to the extension; check the endpoint's delivery log in Stripe.
- A row has an older state than Stripe shows: deliveries are applied in arrival order and the last one wins. The next event for that object corrects it.
- A delivery with no `account` field is the platform's own and is stored with `connected_account` set to `direct`.

**Next**: task 2.

## 2. Read the sync state of an account

**Goal**: see counts and events by type for one account.

**Before you start**: at least one delivery for the account has been applied, and you have the project role `PROJECT_VIEWER` or higher.

**Steps**

Each operation is called as `k9o.extensions.get("stripe").<group>.<verb>(input)`. The group and verb are the operation's `x-k9o-method` in `openapi.yaml` (`paymentIntents.create`, `sync.status`). The input is one object holding each path parameter under its camelCase name as a string (`subscription_id` is `subscriptionId`), the query parameters under `query` and the body fields under `body`, and no other key; the result holds the fields of its success answer. A handle method sends one request to the extension's declared route, with the caller's credential, and the gateway admits operator sessions only.

| Route | Call |
|---|---|
| `GET /sync/status` | `stripe.sync.status` |
| `POST /customers` | `stripe.customers.create` |
| `POST /payment-intents` | `stripe.paymentIntents.create` |
| `POST /subscriptions/:subscription_id/cancel` | `stripe.subscriptions.cancel` |

1. Call `sync.status` with `accountId`, or without it for the platform's own account (`direct`).

`snippets/illustrative/read-sync-status.ts`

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
  // Read the sync state of one Stripe account. Reads your project's tables only; makes no Stripe call.
  const state = await stripe.sync.status({ query: { accountId: "<stripe-account-id>" } });

  console.log(state.livemode, state.customer_count, state.active_subscription_count, state.open_invoice_count);
  for (const entry of state.per_event_type) {
    console.log(entry.event_type, entry.events_consumed, entry.last_event_at);
  }
} catch (error) {
  // A rejection, for example not_found when no event of that account has been received.
  console.log(`Stripe call refused: ${error instanceof Error ? error.message : error}`);
}
```

`snippets/illustrative/read-sync-status.sh`

```bash
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X GET "<gateway-url>/@<project-slug>/extensions/stripe/api/sync/status?accountId=<stripe-account-id>" \
  -H "Authorization: Bearer <operator-token>"
```

**Check**: `customer_count` is the account's rows in `stripe_customers`, `active_subscription_count` those with `status` `active`, `open_invoice_count` invoices with `status` `open`, `refund_count_24h` ledgered `charge.refunded` events in the last 24 hours. `livemode` is the newest ledger row's flag.

**When it goes wrong**

- `404 not_found`: no delivery for that account has been applied, or the id is mistyped.
- `401` or `403` from the gateway: the token is missing, expired or below `PROJECT_VIEWER`.

**Next**: task 3.

## 3. Read the materialised tables

**Goal**: use the customer, subscription, invoice and payment-intent rows in your own queries or Workflows.

**Before you start**: tasks 1 and 2 show rows.

**Steps**

1. Read the table with the platform SDK, filtering on `connected_account` first (`direct` for the platform's own account): every table is keyed by `(connected_account, <object id>)`.

`snippets/illustrative/read-customers.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

// Read the newest customer rows of one account from the table the extension fills.
const customers = await k9o.query<{ customer_id: string; email: string; delinquent: boolean }>(
  "SELECT customer_id, email, delinquent FROM stripe_customers WHERE connected_account = :account ORDER BY created_at_stripe DESC LIMIT 10",
  { account: "direct" },
);

for (const customer of customers.data) {
  console.log(`${customer.customer_id} ${customer.email}${customer.delinquent ? " (delinquent)" : ""}`);
}
```

`snippets/illustrative/read-customers.sh`

```bash
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X POST "<gateway-url>/@<project-slug>/query" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "sql": "SELECT customer_id, email, delinquent FROM stripe_customers WHERE connected_account = $1 ORDER BY created_at_stripe DESC LIMIT 10",
    "params": ["direct"]
  }'
```

2. Read amounts (`amount_due`, `amount_paid`, `amount_remaining`, `amount`, `amount_received`) as integers in the smallest currency unit. `created_at_stripe`, `current_period_start` and `current_period_end` are Unix seconds. `last_event_at` is a timestamp.

**Check**: an `invoice.payment_succeeded` delivery moves the invoice row's `status` to the value Stripe sent and sets `amount_paid`.

**When it goes wrong**

- A row is missing: no event for that object was delivered; the extension does not fetch from Stripe.
- You look for an email or name in the ledger: the ledger holds none; read them from `stripe_customers`.

**Next**: the [API reference](api-reference.md#3-tables) lists every column. Task 4 makes Stripe calls.

## 4. Create a customer, create a payment intent, cancel a subscription

**Goal**: make one Stripe call as a project administrator (role `PROJECT_ADMIN`).

**Before you start**: a Stripe restricted key (`rk_` prefix, never `sk_`) is bound to the install on the `stripe-api` role in the Console. For a payment intent or a cancel, **Payment calls** is on in the install settings.

**Steps**

1. Choose an `idempotency_key` for each POST: 16 to 64 characters of letters, digits, `.`, `_`, `:` or `-`. A new operation gets a new key; a retry of the same operation repeats its key.
2. Call the operation on the handle. Body fields not listed for the route are ignored.

`snippets/illustrative/create-payment-intent.ts`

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
  // Create an unconfirmed payment intent. Creating it charges no one: the customer's own client confirms it.
  // The amount is in minor units (2000 is 20.00 in a two-decimal currency).
  const intent = await stripe.paymentIntents.create({
    body: {
      amount: 2000,
      currency: "usd",
      idempotency_key: "<idempotency-key>",
    },
  });
  console.log(`Created ${intent.id}: ${intent.status}, ${intent.amount} ${intent.currency}`);
} catch (error) {
  // For example K9O_FEATURE_DISABLED while Payment calls is off, or K9O_VALIDATION_ERROR for an amount over the cap.
  console.log(`Stripe call refused: ${error instanceof Error ? error.message : error}`);
}
```

`snippets/illustrative/create-payment-intent.sh`

```bash
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X POST "<gateway-url>/@<project-slug>/extensions/stripe/api/payment-intents" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "amount": 2000,
    "currency": "usd",
    "idempotency_key": "<idempotency-key>"
  }'
```

A customer is created with SDK `snippets/illustrative/create-customer.ts` (`customers.create` with `email`, `name`, `metadata` and `idempotency_key`) or curl `snippets/illustrative/create-customer.sh`. A subscription is cancelled with SDK `snippets/illustrative/cancel-subscription.ts` (`subscriptions.cancel` with `subscriptionId`) or curl `snippets/illustrative/cancel-subscription.sh`, which takes no key and cancels at once.

**Check**: the call resolves with `id`, `status` (`requires_payment_method` for a new intent), `amount`, `currency` and `livemode`. The matching row appears in `stripe_payment_intents` when Stripe's `payment_intent.*` webhook arrives.

**When it goes wrong**

- `403 K9O_FEATURE_DISABLED`: **Payment calls** is off.
- `409 K9O_STATE_CONFLICT` with reason `credential_not_bound`: no key is bound on `stripe-api`.
- `400 K9O_VALIDATION_ERROR`: a field failed its check, for example an amount over the cap or a currency outside the nine.
- `502 K9O_UPSTREAM_UNAVAILABLE` with `context.outcome` `unknown`: repeat the POST with the same `idempotency_key`, never a new one.

**Next**: task 5. The [API reference](api-reference.md#stripe-routes-operators) lists every field and error.

## 5. Follow the data from end to end

**Goal**: know what arrives, where it is stored and what leaves.

**Steps**

1. Arrives: Stripe posts a signed event to the webhook URL. The gateway verifies the signature; the extension receives only verified deliveries.
2. Stored: the extension writes the entity row (customers keep email and name; subscriptions, invoices and payment intents carry the customer's lower-cased email when one is known), the account's `stripe_sync_state` row and the ledger row (ids and types only). A duplicate changes nothing; an unlisted type changes only a counter.
3. Leaves: nothing leaves when an event is received. An operator call sends one request to Stripe through the platform, built only from the fields the route lists, with the restricted key added by the platform.
4. Comes back: the answer to an operator call holds ids, status, amount and timestamps; the Stripe object's own `payment_intent.*` or `customer.*` webhook later writes the row.

**Check**: after a payment intent create, `stripe_payment_intents` has no row until Stripe's `payment_intent.*` delivery arrives; the operator call itself writes no entity row.

**When it goes wrong**: a row never appears after a call because the matching event type is missing from **Recorded event types**; add it (task 6).

**Next**: task 6.

## 6. Change a setting

**Goal**: change what is recorded, the payment ceiling, the call rate or whether the money routes are on.

**Before you start**: a project admin, and a fresh step-up: all four settings are protected.

**Steps**

1. Open the install settings of the extension in the Console.
2. Change **Payment calls**, **Largest payment amount**, **Stripe calls per minute** or **Recorded event types**, and save. Ranges are in the [README](README.md#4-install-and-configure).

**Check**: the next call reads the new value (settings are read on every call). A payment-intent create with an amount above the new ceiling is refused with `400 K9O_VALIDATION_ERROR` before anything is sent to Stripe.

**When it goes wrong**

- The save is refused: the step-up is stale or the value is out of range.
- Calls are refused with `503 settings_unavailable`: the setting could not be read; open the install settings and review them.

**Next**: task 7.

## 7. Rotate the Stripe key

**Goal**: replace the restricted key without a gap.

**Before you start**: a new Stripe restricted key (`rk_` prefix) with write permission for Customers, PaymentIntents and Subscriptions.

**Steps**

1. In the Console, bind the new key on the `stripe-api` role of the install. The platform holds it; the extension never receives it.
2. Make one call to confirm the new key works, for example create a customer (task 4).
3. Delete the old key in the Stripe Dashboard.

**Check**: a call returns `201`, not `409` with reason `credential_not_bound` or `502 K9O_UPSTREAM_UNAVAILABLE` with `context.status` `401`.

**When it goes wrong**: `502` with `context.status` `401` after the swap means Stripe rejects the new key; check its permissions.

**Next**: task 8.

## 8. Stop the extension and remove its data

**Goal**: stop receiving events and calling Stripe, and remove what the extension stored.

**Steps**

1. Turn off **Payment calls** and delete the webhook endpoint in Stripe, so no further deliveries arrive.
2. Remove the key bound on `stripe-api` in the Console.
3. Delete rows you no longer need with your project's table access, for example a customer's rows in `stripe_customers`, `stripe_subscriptions`, `stripe_invoices` and `stripe_payment_intents` (filter on `email` or `customer_id`). The ledger holds no email or name.
4. Remove the extension. Entity rows stay until the extension is removed or you delete them; no retention job exists.

**Check**: Stripe's delivery log shows no new attempts, and a route call returns `409` with reason `credential_not_bound`.

**When it goes wrong**: deliveries keep arriving because the endpoint still exists in Stripe; delete it there.

**Next**: to start again, install the extension and begin at task 1.
