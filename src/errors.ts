/**
 * k9o-stripe: extension-emitted error codes.
 *
 * The `STRIPE_*` codes are the extension's own (namespace boundary Rule 2). The platform's `K9O_*` codes
 * (`K9O_VALIDATION_ERROR`, `K9O_STATE_CONFLICT`, `K9O_FEATURE_DISABLED`, `K9O_RATE_LIMITED`, `K9O_UPSTREAM_UNAVAILABLE`) are
 * used with their platform meaning and are not redefined.
 */

export const STRIPE_ERROR_CODE = {
  /** Stripe answered 429. */
  API_RATE_LIMITED: "STRIPE_API_RATE_LIMITED",
  /** Stripe answered 404: the object does not exist, or the key cannot see it. */
  OBJECT_NOT_FOUND: "STRIPE_OBJECT_NOT_FOUND",
} as const satisfies Record<string, `STRIPE_${string}`>;

export type StripeErrorCode = (typeof STRIPE_ERROR_CODE)[keyof typeof STRIPE_ERROR_CODE];

/** HTTP status paired with each StripeErrorCode. */
export const STRIPE_ERROR_HTTP_STATUS: Record<StripeErrorCode, number> = {
  STRIPE_API_RATE_LIMITED: 503,
  STRIPE_OBJECT_NOT_FOUND: 404,
};
