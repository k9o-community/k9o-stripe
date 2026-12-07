ALTER TABLE stripe_sync_state ADD COLUMN IF NOT EXISTS publishable_key TEXT NOT NULL DEFAULT '';
ALTER TABLE stripe_sync_state ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'read_write';
