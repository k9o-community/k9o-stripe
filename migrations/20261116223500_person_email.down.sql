DROP INDEX IF EXISTS stripe_payment_intents_by_email;
DROP INDEX IF EXISTS stripe_invoices_by_email;
DROP INDEX IF EXISTS stripe_subscriptions_by_email;
ALTER TABLE stripe_payment_intents DROP COLUMN IF EXISTS email;
ALTER TABLE stripe_invoices DROP COLUMN IF EXISTS email;
ALTER TABLE stripe_subscriptions DROP COLUMN IF EXISTS email;
