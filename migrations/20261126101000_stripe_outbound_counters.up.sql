-- k9o-stripe: two small counter tables, no personal data.
--   stripe_rate_counters: calls made in one minute of the install (outbound_api_rate_limit_per_minute); minute_bucket is whole minutes since the epoch.
--   stripe_dropped_counts: deliveries acknowledged and dropped because their event type is not in enabled_event_types, one row per event type (`other` for a type outside the fourteen).
CREATE TABLE stripe_rate_counters (
  minute_bucket BIGINT PRIMARY KEY,
  count         INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE stripe_dropped_counts (
  event_type TEXT PRIMARY KEY,
  count      INTEGER NOT NULL DEFAULT 0
);
