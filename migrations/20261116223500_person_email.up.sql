-- The person's email on the rows that carry a Stripe customer id, trimmed and lower-cased. It is the `contact` subject;
-- the `cus_*` id stays as an identifier and is kept only on a row whose email is known (otherwise `customer_id` is empty).
ALTER TABLE stripe_subscriptions ADD COLUMN email TEXT;
ALTER TABLE stripe_invoices ADD COLUMN email TEXT;
ALTER TABLE stripe_payment_intents ADD COLUMN email TEXT;
CREATE INDEX stripe_subscriptions_by_email ON stripe_subscriptions (connected_account, email);
CREATE INDEX stripe_invoices_by_email ON stripe_invoices (connected_account, email);
CREATE INDEX stripe_payment_intents_by_email ON stripe_payment_intents (connected_account, email);
