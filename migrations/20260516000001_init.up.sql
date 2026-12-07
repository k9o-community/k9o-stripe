-- k9o-stripe — initial schema (6 tables).
--
-- All tables live in the per-project extension schema k9o_<proj_id>_ext_stripe
-- (declared by the platform applicator from manifest.schema.tables; this
-- migration creates them without the schema prefix — the applicator wraps
-- the migration with SET search_path).
--
-- Raw event ledger + 4 materialised entity tables + per-account sync state.

CREATE TABLE stripe_events (
  event_id          TEXT PRIMARY KEY,                  -- Stripe evt_*
  event_type        TEXT NOT NULL,                     -- "customer.created", etc.
  connected_account TEXT NOT NULL,                     -- acct_*; "" for platform-direct events
  livemode          BOOLEAN NOT NULL,
  payload           JSONB NOT NULL,                    -- verbatim event body
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX stripe_events_by_account_received
  ON stripe_events (connected_account, received_at DESC);
CREATE INDEX stripe_events_by_type
  ON stripe_events (event_type, received_at DESC);

CREATE TABLE stripe_customers (
  connected_account  TEXT NOT NULL,
  customer_id        TEXT NOT NULL,                    -- Stripe cus_*
  email              TEXT NOT NULL,
  name               TEXT NOT NULL,
  livemode           BOOLEAN NOT NULL,
  default_currency   TEXT NOT NULL,
  delinquent         BOOLEAN NOT NULL DEFAULT false,
  created_at_stripe  BIGINT NOT NULL,                  -- unix seconds from Stripe
  last_event_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (connected_account, customer_id)
);

CREATE INDEX stripe_customers_by_email
  ON stripe_customers (connected_account, lower(email));

CREATE TABLE stripe_subscriptions (
  connected_account     TEXT NOT NULL,
  subscription_id       TEXT NOT NULL,                 -- Stripe sub_*
  customer_id           TEXT NOT NULL,
  status                TEXT NOT NULL,                 -- "active" | "trialing" | "past_due" | "canceled" | ...
  current_period_start  BIGINT NOT NULL,               -- unix seconds
  current_period_end    BIGINT NOT NULL,
  cancel_at_period_end  BOOLEAN NOT NULL DEFAULT false,
  collection_method     TEXT NOT NULL,                 -- "charge_automatically" | "send_invoice"
  livemode              BOOLEAN NOT NULL,
  created_at_stripe     BIGINT NOT NULL,
  last_event_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (connected_account, subscription_id)
);

CREATE INDEX stripe_subscriptions_by_customer
  ON stripe_subscriptions (connected_account, customer_id);
CREATE INDEX stripe_subscriptions_by_status
  ON stripe_subscriptions (connected_account, status);

CREATE TABLE stripe_invoices (
  connected_account   TEXT NOT NULL,
  invoice_id          TEXT NOT NULL,                   -- Stripe in_*
  customer_id         TEXT NOT NULL,
  subscription_id     TEXT,                            -- null for one-off invoices
  status              TEXT NOT NULL,                   -- "draft" | "open" | "paid" | "uncollectible" | "void"
  amount_due          BIGINT NOT NULL,                 -- smallest currency unit
  amount_paid         BIGINT NOT NULL,
  amount_remaining    BIGINT NOT NULL,
  currency            TEXT NOT NULL,
  hosted_invoice_url  TEXT NOT NULL DEFAULT '',
  livemode            BOOLEAN NOT NULL,
  created_at_stripe   BIGINT NOT NULL,
  last_event_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (connected_account, invoice_id)
);

CREATE INDEX stripe_invoices_by_customer
  ON stripe_invoices (connected_account, customer_id);
CREATE INDEX stripe_invoices_by_status
  ON stripe_invoices (connected_account, status);

CREATE TABLE stripe_payment_intents (
  connected_account     TEXT NOT NULL,
  payment_intent_id     TEXT NOT NULL,                 -- Stripe pi_*
  customer_id           TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL,                 -- "succeeded" | "requires_payment_method" | ...
  amount                BIGINT NOT NULL,
  amount_received       BIGINT NOT NULL,
  currency              TEXT NOT NULL,
  payment_method_types  JSONB NOT NULL DEFAULT '[]'::jsonb,
  livemode              BOOLEAN NOT NULL,
  created_at_stripe     BIGINT NOT NULL,
  last_event_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (connected_account, payment_intent_id)
);

CREATE INDEX stripe_payment_intents_by_customer
  ON stripe_payment_intents (connected_account, customer_id);
CREATE INDEX stripe_payment_intents_by_status
  ON stripe_payment_intents (connected_account, status);

CREATE TABLE stripe_sync_state (
  connected_account     TEXT PRIMARY KEY,              -- acct_*
  publishable_key       TEXT NOT NULL DEFAULT '',
  scope                 TEXT NOT NULL DEFAULT 'read_write',
  last_event_id         TEXT,                          -- Stripe evt_* of last-seen event
  last_event_received   TIMESTAMPTZ,
  installed_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
