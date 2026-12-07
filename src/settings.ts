/**
 * k9o-stripe: the install's own settings and how a read of them is judged. A request body never supplies one of them.
 *
 * The read itself (`GET /@<project>/extensions/<slug>/config`, function/config-reader.ts) fails closed: any non-200 answer,
 * malformed or missing value, timeout or `needsReview` is `undefined`, and the caller refuses. There is no fallback to the
 * declared default.
 */

/**
 * The values the `enabled_event_types` setting may list. They are the Stripe event types with `_` for `.`: the manifest
 * validator refuses a setting value that reads as a host name (`customer.created` does), so the setting spells each type
 * with underscores and this table maps it back to the Stripe type the delivery carries.
 */
export const EVENT_SETTING_TO_TYPE = {
  customer_created: "customer.created",
  customer_updated: "customer.updated",
  customer_deleted: "customer.deleted",
  customer_subscription_created: "customer.subscription.created",
  customer_subscription_updated: "customer.subscription.updated",
  customer_subscription_deleted: "customer.subscription.deleted",
  invoice_created: "invoice.created",
  invoice_finalized: "invoice.finalized",
  invoice_payment_succeeded: "invoice.payment_succeeded",
  invoice_payment_failed: "invoice.payment_failed",
  payment_intent_succeeded: "payment_intent.succeeded",
  payment_intent_payment_failed: "payment_intent.payment_failed",
  charge_succeeded: "charge.succeeded",
  charge_refunded: "charge.refunded",
} as const;
export type EventSettingValue = keyof typeof EVENT_SETTING_TO_TYPE;
export const EVENT_SETTING_VALUES = Object.keys(EVENT_SETTING_TO_TYPE) as EventSettingValue[];
/** The Stripe event types the ingest records. */
export const EVENT_TYPES = Object.values(EVENT_SETTING_TO_TYPE);

/** The declared defaults. Shown to the operator by the Console; never used when a read fails. */
export const DEFAULT_ENABLED_EVENT_SETTING_VALUES: readonly EventSettingValue[] = EVENT_SETTING_VALUES;
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 60;
/** The bounds of `outbound_api_rate_limit_per_minute`; -1 means no ceiling. */
export const RATE_LIMIT_MIN = 1;
export const RATE_LIMIT_MAX = 100_000;
/** `payments_max_amount_minor_units`: default and bounds. 99999999 is the most Stripe accepts for an amount (eight digits). */
export const DEFAULT_MAX_AMOUNT = 100_000;
export const MAX_AMOUNT_MIN = 1;
export const MAX_AMOUNT_MAX = 99_999_999;

export type InstallSettings = {
  readonly paymentsOutboundEnabled: boolean;
  readonly paymentsMaxAmountMinorUnits: number;
  /** Stripe event types (dotted), mapped from the setting's values. */
  readonly enabledEventTypes: readonly string[];
  /** -1 = no ceiling. */
  readonly outboundApiRateLimitPerMinute: number;
};

export interface SettingsReader {
  read(): Promise<InstallSettings | undefined>;
}

/** The settings in an answer's `values`, or `undefined` when any one is missing or out of its declared bounds. */
export function parseSettings(v: Record<string, unknown>): InstallSettings | undefined {
  const flag = v["payments_outbound_enabled"];
  const cap = v["payments_max_amount_minor_units"];
  const types = v["enabled_event_types"];
  const rate = v["outbound_api_rate_limit_per_minute"];
  if (typeof flag !== "boolean") return undefined;
  if (typeof cap !== "number" || !Number.isInteger(cap) || cap < MAX_AMOUNT_MIN || cap > MAX_AMOUNT_MAX) return undefined;
  if (!Array.isArray(types) || types.length > EVENT_SETTING_VALUES.length || !types.every((t) => typeof t === "string" && Object.prototype.hasOwnProperty.call(EVENT_SETTING_TO_TYPE, t))) return undefined;
  if (typeof rate !== "number" || !Number.isInteger(rate) || !(rate === -1 || (rate >= RATE_LIMIT_MIN && rate <= RATE_LIMIT_MAX))) return undefined;
  return { paymentsOutboundEnabled: flag, paymentsMaxAmountMinorUnits: cap, enabledEventTypes: (types as EventSettingValue[]).map((t) => EVENT_SETTING_TO_TYPE[t]), outboundApiRateLimitPerMinute: rate };
}
