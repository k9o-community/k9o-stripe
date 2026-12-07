/**
 * k9o-stripe: the outbound routes. Each makes one Stripe call through the platform's egress (`credentials.send` on the
 * `stripe-api` role) and answers a closed set of fields. All are `operator-jwt` and `PROJECT_ADMIN`; the manifest declares
 * them and test/routes.test.ts pins the declared list, openapi.yaml and this table to one another.
 *
 *   POST /customers                              POST /v1/customers
 *   POST /payment-intents                        POST /v1/payment_intents       (off until payments_outbound_enabled)
 *   POST /subscriptions/:subscription_id/cancel   DELETE /v1/subscriptions/{id}  (off until payments_outbound_enabled)
 *
 * What a request can and cannot do:
 *   - the Stripe body is built only from the fields each route lists (src/outbound.ts, src/form.ts); every other body field is
 *     ignored, including a field named like an install setting, `host` or `url`: a setting comes only from the install's own
 *     settings, and the destination is the role's binding;
 *   - a payment intent is never confirmed: `confirm`, `payment_method` and `off_session` in a body are refused;
 *   - every POST needs a caller-supplied `idempotency_key`, sent as the `Idempotency-Key` header; the DELETE carries none;
 *   - a setting that cannot be read refuses the call; the two money routes are refused while `payments_outbound_enabled` is off;
 *     the per-minute ceiling is counted in `stripe_rate_counters`, and a counter that cannot be read or written refuses the
 *     call. No call is made on any refusal.
 *
 * The audit event after each call carries the route name and status class, never content, and its failure never changes the
 * answer.
 */
import type { BffNamespace, BffRequest, BffResponse, DispatchContext } from "@k9o/extension-runtime";
import type { EgressFetch } from "./credentials.ts";
import {
  SUBSCRIPTION_ID_RE, allow, callStripe, customerForm, enc, idempotencyKey, isObj, paymentIntentForm,
  type Call, type Parsed, type RouteError,
} from "./outbound.ts";
import type { SettingsReader } from "./settings.ts";

export type RateTables = {
  query(table: string, filter?: Record<string, unknown>, opts?: { limit?: number }): Promise<{ rows: Array<Record<string, unknown>> }>;
  upsert(table: string, row: Record<string, unknown>, opts?: { conflictTarget?: string[] }): Promise<{ rowCount: number }>;
  delete?(table: string, filter: Record<string, unknown>): Promise<unknown>;
};

export type AuditEvent = { route: string; status_class: string };

export type RouteDeps = {
  fetch: EgressFetch;
  tables: RateTables;
  settings: SettingsReader;
  nowMs?: () => number;
  /** Best effort: a rejection is swallowed. */
  audit?: (event: AuditEvent) => Promise<void>;
};
export type DepsFor = (ctx: DispatchContext) => RouteDeps | Promise<RouteDeps>;

export type Route = {
  method: "POST";
  /** The declared path template, exactly as in the manifest. */
  path: string;
  run: (req: BffRequest, deps: RouteDeps) => Promise<BffResponse>;
};

/** The verified roles that may use these routes. The manifest says PROJECT_ADMIN and the host enforces it; the handler checks again and fails closed. */
export const ADMIN_ROLES: ReadonlySet<string> = new Set(["PROJECT_ADMIN", "ORG_ADMIN", "ORG_OWNER"]);
/** An operator's POST to the BFF carries at most 1 MiB. */
export const OPERATOR_BFF_MAX_BYTES = 1024 * 1024;

export const RATE_TABLE = "stripe_rate_counters";

function failure(e: RouteError): BffResponse {
  return { status: e.status, body: { error: { code: e.code, message: e.message, ...(e.context !== undefined ? { context: e.context } : {}) } } };
}
const refuse = (status: number, code: string, message: string, context?: Record<string, unknown>): BffResponse => failure({ status, code, message, ...(context !== undefined ? { context } : {}) });

type Plan = { call: Call; answer: (json: Record<string, unknown>) => unknown; okStatus: number };
type Spec = { name: string; money: boolean; plan: (req: BffRequest, cap: number) => Parsed<Plan> };

/** One more call in this minute, or the refusal. A counter that cannot be read or written refuses (fail closed). */
async function countCall(deps: RouteDeps, limit: number): Promise<BffResponse | undefined> {
  if (limit === -1) return undefined;
  const bucket = Math.floor((deps.nowMs ?? Date.now)() / 60_000);
  try {
    const { rows } = await deps.tables.query(RATE_TABLE, { minute_bucket: bucket }, { limit: 1 });
    const row = rows.find((r) => Number(r["minute_bucket"]) === bucket);
    const used = row === undefined ? 0 : Number(row["count"]);
    if (!Number.isInteger(used) || used < 0) return refuse(503, "rate_counter_unavailable", "The call counter could not be read. Nothing was sent.");
    if (used >= limit) return refuse(429, "K9O_RATE_LIMITED", "This install's per-minute limit for Stripe calls is reached. Nothing was sent.");
    await deps.tables.upsert(RATE_TABLE, { minute_bucket: bucket, count: used + 1 }, { conflictTarget: ["minute_bucket"] });
  } catch {
    return refuse(503, "rate_counter_unavailable", "The call counter could not be read or written. Nothing was sent.");
  }
  // Housekeeping only: the minute before this one is no longer needed. A failure here changes nothing.
  try {
    await deps.tables.delete?.(RATE_TABLE, { minute_bucket: bucket - 1 });
  } catch {
    // ignored
  }
  return undefined;
}

async function runOutbound(spec: Spec, req: BffRequest, deps: RouteDeps): Promise<BffResponse> {
  const settings = await deps.settings.read().catch(() => undefined);
  if (spec.money && (settings === undefined || !settings.paymentsOutboundEnabled)) {
    return refuse(403, "K9O_FEATURE_DISABLED", "Payment calls are turned off for this install. Nothing was sent.", { setting: "payments_outbound_enabled" });
  }
  if (settings === undefined) return refuse(503, "settings_unavailable", "The install settings could not be read. Nothing was sent.");

  const planned = spec.plan(req, settings.paymentsMaxAmountMinorUnits);
  if (!planned.ok) return refuse(400, planned.code, planned.message);
  const plan = planned.value;

  const limited = await countCall(deps, settings.outboundApiRateLimitPerMinute);
  if (limited !== undefined) return limited;

  const result = await callStripe(deps.fetch, plan.call);
  try {
    await deps.audit?.({ route: spec.name, status_class: result.statusClass });
  } catch {
    // Best effort: the audit's failure never fails the call.
  }
  if (!result.ok) return failure(result.error);
  return { status: plan.okStatus, body: plan.answer(result.json) };
}

const BAD_BODY = (): Parsed<never> => ({ ok: false, code: "K9O_VALIDATION_ERROR", message: "a JSON object body is required" });

const SPECS: ReadonlyArray<{ method: "POST"; path: string; spec: Spec }> = [
  {
    method: "POST",
    path: "/customers",
    spec: {
      name: "customers.create",
      money: false,
      plan: (req) => {
        const b = req.body;
        if (!isObj(b)) return BAD_BODY();
        const key = idempotencyKey(b);
        if (!key.ok) return key;
        const form = customerForm(b);
        if (!form.ok) return form;
        return { ok: true, value: { okStatus: 201, answer: (j) => allow.customer(j), call: { method: "POST", path: "/v1/customers", form: form.value, idempotencyKey: key.value } } };
      },
    },
  },
  {
    method: "POST",
    path: "/payment-intents",
    spec: {
      name: "payment_intents.create",
      money: true,
      plan: (req, cap) => {
        const b = req.body;
        if (!isObj(b)) return BAD_BODY();
        const key = idempotencyKey(b);
        if (!key.ok) return key;
        const form = paymentIntentForm(b, cap);
        if (!form.ok) return form;
        return { ok: true, value: { okStatus: 201, answer: (j) => allow.paymentIntent(j), call: { method: "POST", path: "/v1/payment_intents", form: form.value, idempotencyKey: key.value } } };
      },
    },
  },
  {
    method: "POST",
    path: "/subscriptions/:subscription_id/cancel",
    spec: {
      name: "subscriptions.cancel",
      money: true,
      plan: (req) => {
        const sid = req.params["subscription_id"];
        // "." and ".." and a leading dot cannot match the pattern.
        if (typeof sid !== "string" || !SUBSCRIPTION_ID_RE.test(sid)) return { ok: false, code: "K9O_VALIDATION_ERROR", message: "subscription_id must look like sub_ followed by 8 to 64 letters or digits" };
        return { ok: true, value: { okStatus: 200, answer: (j) => allow.subscriptionCancel(j), call: { method: "DELETE", path: `/v1/subscriptions/${enc(sid)}` } } };
      },
    },
  },
];

export const ROUTES: readonly Route[] = SPECS.map(({ method, path, spec }) => ({ method, path, run: (req, deps) => runOutbound(spec, req, deps) }));

/**
 * One handler per path (`k9o.bff` keys by path only). Every route first needs a verified operator with an admin role: the host
 * enforces the manifest's `min_role`, and this checks the verified roles again and fails closed.
 */
export function registerRoutes(bff: BffNamespace, routes: readonly Route[], depsFor: DepsFor): void {
  const byPath = new Map<string, Map<string, Route>>();
  for (const r of routes) {
    const m = byPath.get(r.path) ?? new Map<string, Route>();
    m.set(r.method, r);
    byPath.set(r.path, m);
  }
  for (const [path, methods] of byPath) {
    bff.handle(path, async (req, ctx): Promise<BffResponse> => {
      const route = methods.get(req.method.toUpperCase());
      if (route === undefined) return refuse(405, "METHOD_NOT_ALLOWED", `${req.method} is not served on ${path}`);
      if (req.operator === undefined) return refuse(401, "OPERATOR_REQUIRED", "this route needs a signed-in operator");
      if (!req.operator.roles.some((r) => ADMIN_ROLES.has(r))) return refuse(403, "FORBIDDEN", "this route needs the project role PROJECT_ADMIN");
      if (req.body !== null && req.body !== undefined && Buffer.byteLength(JSON.stringify(req.body), "utf8") > OPERATOR_BFF_MAX_BYTES) {
        return refuse(413, "REQUEST_TOO_LARGE", "the request body is over the 1 MiB limit for a request to this route");
      }
      try {
        return await route.run(req, await depsFor(ctx));
      } catch {
        // Never echo what was thrown: it could hold a body.
        return refuse(500, "INTERNAL_ERROR", "the request could not be completed");
      }
    });
  }
}
