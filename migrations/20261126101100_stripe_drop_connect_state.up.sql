-- k9o-stripe: Connect state is gone with the Connect install. Neither column is read or written by the extension.
ALTER TABLE stripe_sync_state DROP COLUMN IF EXISTS publishable_key;
ALTER TABLE stripe_sync_state DROP COLUMN IF EXISTS scope;
