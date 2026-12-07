/**
 * k9o-stripe: the one Stripe call behind each outbound route, and the checks every request passes first.
 *
 * The request goes out through the injected egress fetch (`credentials.send` on the `stripe-api` role); core adds the
 * credential. Nothing here holds a secret or sets a credential header. The url strings are built against
 * https://api.stripe.com only as the request url; the binding decides where the call really goes. Every request carries the
 * pinned `Stripe-Version` below, never one from a caller.
 *
 * One call per route, no retry. A Stripe answer is read into a closed set of fields by the route; no Stripe body or message is
 * passed on. Errors:
 *   - 429                         -> 503 STRIPE_API_RATE_LIMITED
 *   - 404                         -> 404 STRIPE_OBJECT_NOT_FOUND
 *   - 400                         -> 400 K9O_VALIDATION_ERROR (fixed text)
 *   - 409                         -> 409 K9O_STATE_CONFLICT, reason request_in_progress
 *   - 401, 402, 403, 410, other 4xx -> 502 K9O_UPSTREAM_UNAVAILABLE, status only
 *   - 5xx, transport failure, unreadable 2xx -> 502 K9O_UPSTREAM_UNAVAILABLE, context.outcome "unknown" (the call may have
 *     taken effect; the caller repeats a POST with the SAME idempotency_key)
 *   - the role is not bound (core refuses the send) -> 409 K9O_STATE_CONFLICT, reason credential_not_bound
 */
import type { EgressFetch } from "./credentials.ts";
import { STRIPE_ERROR_CODE, STRIPE_ERROR_HTTP_STATUS } from "./errors.ts";
import { encodeForm, intValue, isMetadataKey, METADATA_LIMITS, type Pair } from "./form.ts";

export const STRIPE_API = "https://api.stripe.com";
/** Pinned: the answer allowlists below depend on this version's shapes. Never taken from a request. */
export const STRIPE_VERSION = "2026-11-18.endive";

export const CUSTOMER_ID_RE = /^cus_[A-Za-z0-9]{8,64}$/;
export const SUBSCRIPTION_ID_RE = /^sub_[A-Za-z0-9]{8,64}$/;
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{16,64}$/;
const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}$/;

/** Two-decimal currencies only: zero- and three-decimal ones have a different minor unit, so a single cap would not fit. */
export const CURRENCIES = ["usd", "eur", "gbp", "cad", "aud", "chf", "sek", "nok", "dkk"] as const;

export const CAPS = { email: 254, name: 256 } as const;

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export type Fail = { ok: false; code: string; message: string };
export type Parsed<T> = { ok: true; value: T } | Fail;
const bad = (message: string): Fail => ({ ok: false, code: "K9O_VALIDATION_ERROR", message });

export function idempotencyKey(b: Record<string, unknown>): Parsed<string> {
  const v = b["idempotency_key"];
  if (typeof v !== "string" || !IDEMPOTENCY_KEY_RE.test(v)) return bad("idempotency_key is required: 16 to 64 characters of letters, digits, dot, underscore, colon or hyphen");
  return { ok: true, value: v };
}

export function customerEmail(b: Record<string, unknown>): Parsed<string | undefined> {
  const v = b["email"];
  if (v === undefined) return { ok: true, value: undefined };
  if (typeof v !== "string" || v.length > CAPS.email || !EMAIL_RE.test(v)) return bad("email must be one plain address of at most 254 characters");
  return { ok: true, value: v };
}

export function customerName(b: Record<string, unknown>): Parsed<string | undefined> {
  const v = b["name"];
  if (v === undefined) return { ok: true, value: undefined };
  if (typeof v !== "string" || v.trim() === "" || [...v].length > CAPS.name) return bad("name must be a string of 1 to 256 characters");
  return { ok: true, value: v };
}

/** `metadata`: at most 10 keys, each key matching the pattern, each value a string of at most 500 characters, the whole at most 4 KB. */
export function metadataPairs(raw: unknown): Parsed<Pair[]> {
  if (raw === undefined) return { ok: true, value: [] };
  if (!isObj(raw)) return bad("metadata must be an object of string values");
  const keys = Object.keys(raw);
  if (keys.length > METADATA_LIMITS.keys) return bad(`metadata holds at most ${METADATA_LIMITS.keys} keys`);
  const out: Pair[] = [];
  for (const k of keys) {
    const v = raw[k];
    if (!isMetadataKey(k)) return bad("a metadata key must be 1 to 40 characters of letters, digits, underscore, hyphen or dot, and not start with a dot or hold two dots");
    if (typeof v !== "string" || [...v].length > METADATA_LIMITS.value) return bad(`each metadata value must be a string of at most ${METADATA_LIMITS.value} characters`);
    out.push([`metadata[${k}]`, v]);
  }
  if (Buffer.byteLength(JSON.stringify(raw), "utf8") > METADATA_LIMITS.total) return bad("metadata is over 4 KB");
  return { ok: true, value: out };
}

/** `amount`: a JSON integer from 1 to the install's cap. A float, a string, zero or a negative is refused. */
export function amount(b: Record<string, unknown>, cap: number): Parsed<number> {
  const v = b["amount"];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1 || v > cap) return bad(`amount must be a whole number of minor units from 1 to ${cap}`);
  return { ok: true, value: v };
}

export function currency(b: Record<string, unknown>): Parsed<string> {
  const v = b["currency"];
  if (typeof v !== "string" || !(CURRENCIES as readonly string[]).includes(v)) return bad(`currency must be one of ${CURRENCIES.join(", ")} (lower case)`);
  return { ok: true, value: v };
}

export function optCustomerId(b: Record<string, unknown>): Parsed<string | undefined> {
  const v = b["customer_id"];
  if (v === undefined) return { ok: true, value: undefined };
  if (typeof v !== "string" || !CUSTOMER_ID_RE.test(v)) return bad("customer_id must look like cus_ followed by 8 to 64 letters or digits");
  return { ok: true, value: v };
}

export function enc(segment: string): string {
  return encodeURIComponent(segment);
}

export type RouteError = { status: number; code: string; message: string; context?: Record<string, unknown> };

export type CallResult =
  | { ok: true; status: number; json: Record<string, unknown>; statusClass: string }
  | { ok: false; error: RouteError; statusClass: string };

const classOf = (status: number): string => `${Math.floor(status / 100)}xx`;

/** Whether a thrown send error is core saying the role has no credential bound to this install. */
export function isNotBound(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return (e as { code?: unknown }).code === "K9O_CREDENTIAL_ROLE_UNBOUND";
}

const UNKNOWN = { outcome: "unknown" } as const;

export type Call = {
  method: "POST" | "DELETE";
  path: string;
  /** The form pairs of a POST; absent for the DELETE. */
  form?: readonly Pair[];
  /** The caller's Idempotency-Key; POST only (Stripe documents keys for POST, and a DELETE is repeatable). */
  idempotencyKey?: string;
};

export async function callStripe(fetch: EgressFetch, call: Call): Promise<CallResult> {
  const headers: Record<string, string> = { accept: "application/json", "stripe-version": STRIPE_VERSION };
  let body: string | undefined;
  if (call.method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    if (call.idempotencyKey !== undefined) headers["Idempotency-Key"] = call.idempotencyKey;
    body = encodeForm(call.form ?? []);
  }
  let res: Response;
  try {
    res = await fetch(`${STRIPE_API}${call.path}`, { method: call.method, headers, ...(body !== undefined ? { body } : {}) });
  } catch (e) {
    if (isNotBound(e)) {
      return { ok: false, statusClass: "unsent", error: { status: 409, code: "K9O_STATE_CONFLICT", message: "No Stripe credential is bound to this install. Nothing was sent.", context: { reason: "credential_not_bound" } } };
    }
    // Never echo what was thrown. The call may have gone out.
    return { ok: false, statusClass: "unknown", error: { status: 502, code: "K9O_UPSTREAM_UNAVAILABLE", message: "Stripe could not be reached. The call may have taken effect; repeat a POST with the same idempotency_key.", context: UNKNOWN } };
  }

  const status = res.status;
  const fail = (e: RouteError): CallResult => ({ ok: false, statusClass: classOf(status), error: e });
  if (status === 429) {
    const code = STRIPE_ERROR_CODE.API_RATE_LIMITED;
    return fail({ status: STRIPE_ERROR_HTTP_STATUS[code], code, message: "Stripe's rate limit was reached." });
  }
  if (status === 404) {
    const code = STRIPE_ERROR_CODE.OBJECT_NOT_FOUND;
    return fail({ status: STRIPE_ERROR_HTTP_STATUS[code], code, message: "The object was not found, or the key cannot see it." });
  }
  if (status === 400) return fail({ status: 400, code: "K9O_VALIDATION_ERROR", message: "Stripe refused the request." });
  if (status === 409) return fail({ status: 409, code: "K9O_STATE_CONFLICT", message: "A request with this idempotency_key is still running.", context: { reason: "request_in_progress" } });
  if (status >= 500) return fail({ status: 502, code: "K9O_UPSTREAM_UNAVAILABLE", message: "Stripe answered with an error. The call may have taken effect; repeat a POST with the same idempotency_key.", context: { status, ...UNKNOWN } });
  if (status < 200 || status > 299) return fail({ status: 502, code: "K9O_UPSTREAM_UNAVAILABLE", message: "Stripe answered with an error.", context: { status } });
  try {
    const parsed: unknown = await res.json();
    if (isObj(parsed)) return { ok: true, status, json: parsed, statusClass: "2xx" };
  } catch {
    // fall through
  }
  return { ok: false, statusClass: "2xx", error: { status: 502, code: "K9O_UPSTREAM_UNAVAILABLE", message: "Stripe's answer could not be read. The call may have taken effect; repeat a POST with the same idempotency_key.", context: { status, ...UNKNOWN } } };
}

// ---- the plans: what each route sends ---------------------------------------------------------------------------------------

/** Parameters a caller may never send on a payment intent: one that confirms, attaches a payment method or charges off session. */
export const REFUSED_PAYMENT_FIELDS = ["confirm", "payment_method", "off_session"] as const;

export function customerForm(b: Record<string, unknown>): Parsed<Pair[]> {
  const email = customerEmail(b);
  if (!email.ok) return email;
  const name = customerName(b);
  if (!name.ok) return name;
  const meta = metadataPairs(b["metadata"]);
  if (!meta.ok) return meta;
  const pairs: Pair[] = [];
  if (email.value !== undefined) pairs.push(["email", email.value]);
  if (name.value !== undefined) pairs.push(["name", name.value]);
  pairs.push(...meta.value);
  return { ok: true, value: pairs };
}

export function paymentIntentForm(b: Record<string, unknown>, cap: number): Parsed<Pair[]> {
  for (const f of REFUSED_PAYMENT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(b, f)) return bad(`${f} is not accepted: creating a payment intent never confirms it or charges anyone`);
  }
  const amt = amount(b, cap);
  if (!amt.ok) return amt;
  const cur = currency(b);
  if (!cur.ok) return cur;
  const cus = optCustomerId(b);
  if (!cus.ok) return cus;
  const pairs: Pair[] = [["amount", intValue(amt.value)], ["currency", cur.value], ["automatic_payment_methods[enabled]", "true"]];
  if (cus.value !== undefined) pairs.push(["customer", cus.value]);
  return { ok: true, value: pairs };
}

// ---- the allowlists: what each answer carries back -------------------------------------------------------------------------

const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) ? v : null);
const word = (v: unknown): string | null => (typeof v === "string" && /^[a-z_]{1,40}$/.test(v) ? v : null);
const id = (v: unknown, re: RegExp): string | null => (typeof v === "string" && re.test(v) ? v : null);
/** Stripe's integer unix seconds as an ISO time. */
const at = (v: unknown): string | null => {
  const n = int(v);
  if (n === null || n < 0 || n > 8_640_000_000_000) return null;
  return new Date(n * 1000).toISOString();
};

export const allow = {
  customer: (j: Record<string, unknown>) => ({ id: id(j["id"], CUSTOMER_ID_RE), livemode: bool(j["livemode"]), created_at: at(j["created"]) }),
  paymentIntent: (j: Record<string, unknown>) => ({
    id: id(j["id"], /^pi_[A-Za-z0-9]{8,64}$/),
    status: word(j["status"]),
    amount: int(j["amount"]),
    currency: typeof j["currency"] === "string" && /^[a-z]{3}$/.test(j["currency"]) ? j["currency"] : null,
    livemode: bool(j["livemode"]),
  }),
  subscriptionCancel: (j: Record<string, unknown>) => ({ id: id(j["id"], SUBSCRIPTION_ID_RE), status: word(j["status"]), canceled_at: at(j["canceled_at"]), livemode: bool(j["livemode"]) }),
};
