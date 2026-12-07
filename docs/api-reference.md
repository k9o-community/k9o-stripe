# Stripe API reference

For operators and integrators. Every route, table, setting, event and error of Stripe. For orientation, see the [README](README.md); for tasks, the [usage guide](usage-guide.md).

The packaged function (`function/main.ts`) registers one webhook ingress handler, one Console endpoint and three operator routes that call Stripe.

URL of every route called by an operator: `<gateway-url>/@<project-slug>/extensions/stripe/api<path>`. Each takes `Authorization: Bearer <operator-token>`. A POST with a body also takes `Content-Type: application/json`.

## Contents

1. [Functions](#1-functions)
2. [Routes and webhooks](#2-routes-and-webhooks)
3. [Tables](#3-tables)
4. [Schedules](#4-schedules)
5. [Settings](#5-settings)
6. [Events the extension writes](#6-events-the-extension-writes)
7. [Errors](#7-errors)

## 1. Functions

One sandbox function, `host` (`bun`, entry `function/main.ts`), receives the webhook ingress frame for `/stripe`, the Console `GET /sync/status` request and the three operator routes. It holds no Stripe credential: each Stripe call goes through `credentials.send` on the `stripe-api` role and the platform adds the restricted key. The manifest declares no lifecycle hooks.

## 2. Routes and webhooks

### `POST /stripe` (webhook ingress)

Handle method: `webhooks.receive`

Applies one Stripe delivery to the project tables.

| | |
|---|---|
| Called by | the gateway, after it verifies `Stripe-Signature` (scheme `stripe-v1`, against the signing secret registered for the project) |
| Needs | a delivery that passed gateway verification; the extension checks no signature |
| Idempotent | yes (key: the event `id` in the body; the gateway `deliveryId` when the body has none) |
| Limits | none set by the extension |

The install's **Recorded event types** setting is read for each delivery. A type that is not listed is acknowledged and dropped: the only write is an integer count in `stripe_dropped_counts`, one row per type (`other` for a type outside the 14). A setting that cannot be read throws, so the gateway retries and nothing is written.

**Input**: the Stripe event JSON. Read fields: `id`, `type`, `account`, `livemode`, `data.object`.

**Output** (any normal return acknowledges the delivery)

| Field | Type | Notes |
|---|---|---|
| `status` | string | `applied`, `duplicate`, `ignored` or `dropped`. |
| `event_id` | string | Present for `applied` and `duplicate`. |
| `event_type` | string | `applied` and `dropped`. |
| `tables_written` | array of string | `applied` only: the tables written, ledger last. |
| `reason` | string | `ignored` only: `body is not a JSON object` or `no event id and no delivery id`. |

An exception from a table write is not caught: the gateway retries the delivery. A retry re-applies the entity upserts (idempotent on their keys) because the ledger row is written last.

**Errors**: none returned by the extension. A delivery whose signature fails is dropped by the gateway and never reaches it. A table-write failure makes the gateway retry the delivery.

**Example**: Stripe sends the deliveries. Read the stored result with `snippets/illustrative/read-sync-status.ts`.

### `GET /sync/status`

Handle method: `sync.status`

Returns the sync state of one account from the project's tables. No Stripe call.

| | |
|---|---|
| Called by | the Console dashboard, an operator |
| Needs | `PROJECT_VIEWER` (`operator-jwt`) |
| Idempotent | yes (read only) |
| Limits | 1,000 rows a page, 10 pages a count |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `accountId` (query) | string | no | `direct` | The account id, `acct_*`, or `direct` for the platform's own account. Trimmed. |

**Output** (`200`)

| Field | Type | Notes |
|---|---|---|
| `stripe_user_id` | string | The `accountId` asked for. |
| `livemode` | boolean | The newest ledger row's flag; `false` with no events. |
| `lag_events` | integer | Always `0`. |
| `customer_count` | integer | Rows in `stripe_customers`. |
| `active_subscription_count` | integer | `stripe_subscriptions` rows with `status` `active`. |
| `open_invoice_count` | integer | `stripe_invoices` rows with `status` `open`. |
| `dispute_count` | integer | Ledger rows whose type starts `charge.dispute`. |
| `refund_count_24h` | integer | Ledger `charge.refunded` rows received in the last 24 hours. |
| `payout_state_pending` | integer | Always `0`. |
| `per_event_type` | array of object | `{ event_type, events_consumed, last_event_at? }`, most events first. `last_event_at` is Unix seconds. |

The OpenAPI schema also lists `last_sync_started_at`, `last_sync_completed_at` and `backfill_status`; the answer never carries them. No key, scope or token is read or returned.

**Errors**

| Code | Status | When | What to do |
|---|---|---|---|
| `not_found` | 404 | No `stripe_sync_state` row for the account. | Wait for a delivery that names the account. |

An error answer is `{ "code", "message" }`. A platform error (unauthorised, forbidden) comes from the gateway.

**Example**: SDK `snippets/illustrative/read-sync-status.ts`; curl `snippets/illustrative/read-sync-status.sh`

### Stripe routes (operators)

All three need `PROJECT_ADMIN` (`operator-jwt`), make exactly one Stripe call, never retry, and send `Stripe-Version: 2026-11-18.endive` (pinned in `src/outbound.ts`, never taken from a request). A body field that a route does not list is ignored, including `host`, `url`, `expand`, `receipt_email` and any setting name. A body never changes an install setting. A request is refused before any call when the per-minute ceiling is reached (`429 K9O_RATE_LIMITED`, counted in `stripe_rate_counters`); a counter that cannot be read or written refuses it (`503 rate_counter_unavailable`). A setting that cannot be read refuses it (`503 settings_unavailable`; `403` on the two money routes).

**`idempotency_key`** (body, every POST, required): 16 to 64 characters of letters, digits, `.`, `_`, `:` or `-`. Sent to Stripe as the `Idempotency-Key` header. The extension never generates, stores or changes one, so repeat the same key to retry. A missing or malformed key is `400 K9O_VALIDATION_ERROR` and nothing is sent.

#### `POST /customers`

Handle method: `customers.create`

| | |
|---|---|
| Called by | operator |
| Needs | `PROJECT_ADMIN` (`operator-jwt`), in the project the token belongs to |
| Idempotent | yes (key: `idempotency_key`, sent to Stripe as `Idempotency-Key`) |
| Limits | 60 calls a minute by default (setting); 1 MiB body |

One call, `POST /v1/customers`, form encoded.

| Field | Type | Required | Notes |
|---|---|---|---|
| `idempotency_key` | string | yes | As above. |
| `email` | string | no | One plain address, at most 254 characters. |
| `name` | string | no | 1 to 256 characters. |
| `metadata` | object | no | At most 10 keys; a key is 1 to 40 characters of letters, digits, `_`, `-` or `.` (not leading, no `..`); values are strings of at most 500 characters; 4 KB in all. |

**Output** (`201`): `id` (`cus_...`), `livemode`, `created_at` (ISO time). No email, name or metadata.

**Example**: SDK `snippets/illustrative/create-customer.ts`; curl `snippets/illustrative/create-customer.sh`

#### `POST /payment-intents`

Handle method: `paymentIntents.create`

| | |
|---|---|
| Called by | operator |
| Needs | `PROJECT_ADMIN` (`operator-jwt`), in the project the token belongs to |
| Idempotent | yes (key: `idempotency_key`) |
| Limits | 60 calls a minute by default; amount cap from the setting; 1 MiB body |

One call, `POST /v1/payment_intents`. Off until **Payment calls** is on (`403 K9O_FEATURE_DISABLED`, nothing sent or counted). The request carries the fixed pair `automatic_payment_methods[enabled]=true`. It never sends `confirm` and attaches no payment method, so it charges no one; the customer's own client confirms the intent. `confirm`, `payment_method` and `off_session` in the body are refused with `400 K9O_VALIDATION_ERROR`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `idempotency_key` | string | yes | As above. |
| `amount` | integer | yes | Minor units, 1 to the **Largest payment amount** setting (default 100000, at most 99999999). A float, string, zero or negative is refused. |
| `currency` | string | yes | Lower case, one of `usd`, `eur`, `gbp`, `cad`, `aud`, `chf`, `sek`, `nok`, `dkk` (two-decimal currencies only). |
| `customer_id` | string | no | `cus_` followed by 8 to 64 letters or digits. |

**Output** (`201`): `id` (`pi_...`), `status`, `amount`, `currency`, `livemode`. Never a client secret.

**Example**: SDK `snippets/illustrative/create-payment-intent.ts`; curl `snippets/illustrative/create-payment-intent.sh`

#### `POST /subscriptions/:subscription_id/cancel`

Handle method: `subscriptions.cancel`

| | |
|---|---|
| Called by | operator |
| Needs | `PROJECT_ADMIN` (`operator-jwt`), in the project the token belongs to |
| Idempotent | repeatable; no key is sent |
| Limits | 60 calls a minute by default |

One call, `DELETE /v1/subscriptions/{id}`. Off until **Payment calls** is on. `subscription_id` is `sub_` followed by 8 to 64 letters or digits; `.`, `..` and a leading dot cannot match. No body is read, no option for invoicing or proration is chosen (Stripe's defaults apply), and no `Idempotency-Key` is sent: Stripe documents idempotency keys for POST, and a DELETE is repeatable. Cancelling is immediate and cannot be undone here.

**Output** (`200`): `id`, `status`, `canceled_at` (ISO time), `livemode`.

**Example**: SDK `snippets/illustrative/cancel-subscription.ts`; curl `snippets/illustrative/cancel-subscription.sh`

**Errors** (all three routes): see [section 7](#7-errors).

Each call writes one platform audit event, `extension.stripe.outbound_call`, carrying the route name and status class only.

## 3. Tables

Eight tables, created by the extension's migrations. Only the extension writes them. The project reads them with its own table access, and no read page size is set beyond the status route's 1,000 rows. No retention job exists: rows stay until the extension is removed or you delete them. Column types are given as the wire type; a column marked "no" for null always holds a value.

### `stripe_events`

The ledger. Primary key `event_id`. Indexes `(connected_account, received_at DESC)` and `(event_type, received_at DESC)`. Holds no personal data.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `event_id` | string | no | | `evt_*`. |
| `event_type` | string | no | | The dotted type, or `unknown` when it is not one of the 14. |
| `connected_account` | string | no | | `acct_*`; `direct` for a delivery that names no account. |
| `livemode` | boolean | no | | |
| `payload` | JSON | no | | `{ id, type, object, object_id }` only; each `null` when absent. |
| `received_at` | ISO 8601 timestamp | no | now | |

### `stripe_customers`

Primary key `(connected_account, customer_id)`. Index `(connected_account, lower(email))`. Holds email and name.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `connected_account` | string | no | | |
| `customer_id` | string | no | | `cus_*`. |
| `email` | string | no | | Lower-cased. |
| `name` | string | no | | |
| `livemode` | boolean | no | | |
| `default_currency` | string | no | `usd` | From the object's `currency`. |
| `delinquent` | boolean | no | `false` | |
| `created_at_stripe` | integer | no | | Unix seconds. |
| `last_event_at` | ISO 8601 timestamp | no | now | |

A `customer.deleted` event upserts the customer row from the delivered object; it does not delete it.

### `stripe_subscriptions`

Primary key `(connected_account, subscription_id)`. Indexes on `(connected_account, customer_id)`, `(connected_account, status)` and `(connected_account, email)`.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `connected_account` | string | no | | |
| `subscription_id` | string | no | | `sub_*`. |
| `customer_id` | string | no | | Empty when no email is known for the customer. |
| `email` | string | yes | | The customer's email from `stripe_customers`, lower-cased; null when unknown. |
| `status` | string | no | `incomplete` | Stripe's status word. |
| `current_period_start`, `current_period_end` | integer | no | | Unix seconds. |
| `cancel_at_period_end` | boolean | no | `false` | |
| `collection_method` | string | no | `charge_automatically` | |
| `livemode` | boolean | no | | |
| `created_at_stripe` | integer | no | | Unix seconds. |
| `last_event_at` | ISO 8601 timestamp | no | now | |

### `stripe_invoices`

Primary key `(connected_account, invoice_id)`. Indexes on `(connected_account, customer_id)`, `(connected_account, status)` and `(connected_account, email)`.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `connected_account` | string | no | | |
| `invoice_id` | string | no | | `in_*`. |
| `customer_id` | string | no | | Empty when no email is known. |
| `email` | string | yes | | The invoice's `customer_email`, else the email on the customer's `stripe_customers` row; lower-cased; null when unknown. |
| `subscription_id` | string | yes | | Null for a one-off invoice. |
| `status` | string | no | `draft` | |
| `amount_due`, `amount_paid`, `amount_remaining` | integer | no | | Smallest currency unit. |
| `currency` | string | no | | |
| `hosted_invoice_url` | string | no | empty | |
| `livemode` | boolean | no | | |
| `created_at_stripe` | integer | no | | Unix seconds. |
| `last_event_at` | ISO 8601 timestamp | no | now | |

### `stripe_payment_intents`

Primary key `(connected_account, payment_intent_id)`. Indexes on `(connected_account, customer_id)`, `(connected_account, status)` and `(connected_account, email)`.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `connected_account` | string | no | | |
| `payment_intent_id` | string | no | | `pi_*`. |
| `customer_id` | string | no | empty | Empty when no email is known. |
| `email` | string | yes | | The payment intent's `receipt_email`, else the email on the customer's `stripe_customers` row; lower-cased; null when unknown. |
| `status` | string | no | `requires_payment_method` | |
| `amount`, `amount_received` | integer | no | | Smallest currency unit. |
| `currency` | string | no | | |
| `payment_method_types` | array of string | no | `[]` | |
| `livemode` | boolean | no | | |
| `created_at_stripe` | integer | no | | Unix seconds. |
| `last_event_at` | ISO 8601 timestamp | no | now | |

### `stripe_sync_state`

Primary key `connected_account`. Every applied delivery creates or updates its account's row (`direct` when it names none). No personal data.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `connected_account` | string | no | | `acct_*` or `direct`. |
| `last_event_id` | string | yes | | `evt_*` of the last applied event. |
| `last_event_received` | ISO 8601 timestamp | yes | | |
| `installed_at` | ISO 8601 timestamp | no | now | Set when the row is created. |

### `stripe_rate_counters`

Primary key `minute_bucket` (integer, whole minutes since the epoch). Column `count` (integer, no null, default 0): calls made in that minute, for `outbound_api_rate_limit_per_minute`. No personal data.

### `stripe_dropped_counts`

Primary key `event_type` (string: one of the 14, or `other`). Column `count` (integer, no null, default 0): deliveries acknowledged and dropped because their type is not recorded. No personal data.

## 4. Schedules

None. The extension declares no schedule.

## 5. Settings

Read on every call from the install's own settings with the dispatch's plugin token. A value that is missing, out of range or unreadable refuses the call; there is no fallback to the default. A change takes effect on the next call, including for work already running. All four are protected: a project admin changes them, and a change needs a fresh step-up.

| Setting | Type | Default | Range | Read by |
|---|---|---|---|---|
| `payments_outbound_enabled` | boolean | `false` | | `POST /payment-intents`, `POST /subscriptions/:subscription_id/cancel` |
| `payments_max_amount_minor_units` | integer | `100000` | 1 to 99999999 | `POST /payment-intents` |
| `outbound_api_rate_limit_per_minute` | integer | `60` | 1 to 100000, or -1 for no limit | the three Stripe routes |
| `enabled_event_types` | array of string | all 14 | the 14 event types, each written with an underscore for every dot (`customer_subscription_created` is `customer.subscription.created`) | the `/stripe` ingest |

## 6. Events the extension writes

The extension writes one platform audit event, `extension.stripe.outbound_call`, for each Stripe call, carrying the route name and status class only. It emits no webhook. The manifest requests `webhooks.subscribe` for 14 Stripe events: `stripe.customer.created`, `.updated`, `.deleted`; `stripe.customer.subscription.created`, `.updated`, `.deleted`; `stripe.invoice.created`, `.finalized`, `.payment_succeeded`, `.payment_failed`; `stripe.payment_intent.succeeded`, `.payment_failed`; `stripe.charge.succeeded`, `.refunded`. Table effect by Stripe type:

| Stripe type | Rows written |
|---|---|
| `customer.created`, `.updated`, `.deleted` | `stripe_customers` |
| `customer.subscription.*` | `stripe_subscriptions` |
| `invoice.*` | `stripe_invoices` |
| `payment_intent.*` | `stripe_payment_intents` |
| `charge.*`, any other type | none (ledger and sync state only) |

## 7. Errors

An error answer is `{ "code", "message" }`. The webhook returns the results in [section 2](#2-routes-and-webhooks) and `/sync/status` returns `not_found`. The three Stripe routes return:

| Code | Status | Reasons | When | Retry |
|---|---|---|---|---|
| `K9O_VALIDATION_ERROR` | 400 | none | A field failed its check, or Stripe answered 400 (fixed text; Stripe's message is never echoed). A reused key with different parameters is also a 400. | No: fix the request. |
| `K9O_FEATURE_DISABLED` | 403 | none | **Payment calls** is off, or its setting cannot be read. | After you turn it on. |
| `STRIPE_OBJECT_NOT_FOUND` | 404 | none | Stripe answered 404. | No. |
| `K9O_STATE_CONFLICT` | 409 | `credential_not_bound`: no key is bound on the `stripe-api` role, nothing was sent. `request_in_progress`: Stripe answered 409 because a request with the same `idempotency_key` is running. | See reason. | After you bind a key; or repeat unchanged after a wait. |
| `K9O_RATE_LIMITED` | 429 | none | The install's per-minute ceiling is reached; counted in `stripe_rate_counters`. | In the next minute. |
| `STRIPE_API_RATE_LIMITED` | 503 | none | Stripe answered 429. | Yes, later. |
| `K9O_UPSTREAM_UNAVAILABLE` | 502 | `context.status` only for Stripe 401, 402, 403, 410 or another 4xx; `context.outcome` `unknown` for a 5xx, a transport failure or an unreadable answer (the call may have taken effect) | See reason. | A POST: repeat with the same `idempotency_key`. |
| `rate_counter_unavailable` | 503 | none | The counter could not be read or written; the request is refused before any call. | Yes. |
| `settings_unavailable` | 503 | none | A setting could not be read; on the two money routes this is `403 K9O_FEATURE_DISABLED`. | After you review the install settings. |

The extension's own codes are in `src/errors.ts`: `STRIPE_API_RATE_LIMITED` (503) and `STRIPE_OBJECT_NOT_FOUND` (404). Platform errors (unauthorised, forbidden) come from the gateway.
