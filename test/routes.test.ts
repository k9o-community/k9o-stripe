/**
 * k9o-stripe: the outbound routes, through the real `k9o.bff` namespace (what the invoke server dispatches a `bff` frame into).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createExtensionClient, type BffRequest, type DispatchContext } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { registerBff } from "../src/bff.ts";
import { credentialsFetch } from "../src/credentials.ts";
import { outboundCallPayload } from "../src/audit.ts";
import { encodeForm } from "../src/form.ts";
import { CURRENCIES, STRIPE_VERSION } from "../src/outbound.ts";
import { ROUTES, registerRoutes, type AuditEvent, type RouteDeps } from "../src/routes.ts";
import { parseSettings, type InstallSettings } from "../src/settings.ts";

const NOW = Date.parse("2026-11-26T12:00:30.000Z");
const BUCKET = Math.floor(NOW / 60_000);
const ctx: DispatchContext = { kind: "bff", client: {} };
const ADMIN = { sub: "usr_1", roles: ["PROJECT_ADMIN"], org_id: "o", project_id: "p", request_id: "r" };
const CAP = 100_000;
const SETTINGS: InstallSettings = { paymentsOutboundEnabled: true, paymentsMaxAmountMinorUnits: CAP, enabledEventTypes: ["customer.created"], outboundApiRateLimitPerMinute: 60 };
const KEY = "key-0123456789abcdef";

type Sent = { url: string; init: { method: string; headers?: Record<string, string>; body?: string } };
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

class KErr extends Error {
  constructor(readonly code: string, readonly context: Record<string, unknown> = {}) {
    super(code);
  }
}

function fakeTables(opts: { failQuery?: boolean; failUpsert?: boolean } = {}) {
  const store = new Map<number, number>();
  const log: string[] = [];
  return {
    store,
    log,
    tables: {
      async query(_t: string, f?: Record<string, unknown>) {
        log.push("query");
        if (opts.failQuery) throw new Error("db down");
        const b = Number(f?.["minute_bucket"]);
        return { rows: store.has(b) ? [{ minute_bucket: b, count: store.get(b) }] : [] };
      },
      async upsert(_t: string, row: Record<string, unknown>) {
        log.push("upsert");
        if (opts.failUpsert) throw new Error("db down");
        store.set(Number(row["minute_bucket"]), Number(row["count"]));
        return { rowCount: 1 };
      },
      async delete(_t: string, f: Record<string, unknown>) {
        log.push("delete");
        store.delete(Number(f["minute_bucket"]));
        return {};
      },
    },
  };
}

function mount(
  answers: Array<Response | Error> = [json(200, {})],
  o: { settings?: InstallSettings | undefined; tables?: ReturnType<typeof fakeTables>; audit?: (e: AuditEvent) => Promise<void> } = {},
) {
  const sent: Sent[] = [];
  let i = 0;
  const fetch = async (url: string, init: Sent["init"]): Promise<Response> => {
    sent.push({ url, init });
    const a = answers[Math.min(i++, answers.length - 1)]!;
    if (a instanceof Error) throw a;
    return a.clone();
  };
  const t = o.tables ?? fakeTables();
  const audits: AuditEvent[] = [];
  const settings = "settings" in o ? o.settings : SETTINGS;
  const deps: RouteDeps = { fetch, tables: t.tables, settings: { read: async () => settings }, nowMs: () => NOW, audit: o.audit ?? (async (e) => void audits.push(e)) };
  const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
  registerRoutes(bff, ROUTES, () => deps);
  return { bff, sent, deps, t, audits };
}
type M = ReturnType<typeof mount>;

async function call(m: M, path: string, body: unknown = null, opts: { params?: Record<string, string>; operator?: BffRequest["operator"] | null; method?: string } = {}) {
  const operator = opts.operator === undefined ? ADMIN : opts.operator;
  const req: BffRequest = { path, params: opts.params ?? {}, method: opts.method ?? "POST", query: {}, headers: {}, body, ...(operator !== null ? { operator } : {}) };
  return m.bff.dispatch(req, ctx);
}
const errCode = (r: { body?: unknown }): string => (r.body as { error: { code: string } }).error.code;
const header = (s: Sent | undefined, name: string): string | undefined => Object.entries(s?.init.headers ?? {}).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
const decoded = (s: Sent | undefined): Array<[string, string]> => [...new URLSearchParams(s?.init.body ?? "").entries()];

const CUS = { id: "cus_ABCDEFGH12", livemode: false, created: 1_790_000_000, email: "SECRET@example.com", name: "SECRET NAME", metadata: { a: "SECRET" } };
const PI = { id: "pi_ABCDEFGH12", status: "requires_payment_method", amount: 2000, currency: "usd", livemode: false, client_secret: "pi_ABCDEFGH12_secret_SECRET", receipt_email: "SECRET@example.com" };
const SUB = { id: "sub_ABCDEFGH12", status: "canceled", canceled_at: 1_790_000_100, livemode: false, customer: "cus_SECRET", items: { data: [] } };
const SID = "sub_ABCDEFGH12";

const CUSTOMER_BODY = { email: "a@example.com", name: "A B", metadata: { order_id: "6735" }, idempotency_key: KEY };
const PI_BODY = { amount: 2000, currency: "usd", customer_id: "cus_ABCDEFGH12", idempotency_key: KEY };

describe("the declared routes, openapi and the route table are one list", () => {
  const eps = (manifest.external_endpoints ?? []) as unknown as Array<{ method: string; path: string; auth: string; min_role?: string }>;
  const table = ROUTES.map((r) => `${r.method} ${r.path}`).sort();

  test("the manifest's endpoints are the status route plus exactly the ROUTES table", () => {
    expect(eps.map((e) => `${e.method} ${e.path}`).sort()).toEqual(["GET /sync/status", ...table].sort());
    expect(table).toEqual(["POST /customers", "POST /payment-intents", "POST /subscriptions/:subscription_id/cancel"].sort());
  });

  test("openapi.yaml documents the same operations: the table, the status route and the webhook path", () => {
    const text = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
    const ops: string[] = [];
    let path = "";
    for (const line of text.split("\n")) {
      const p = /^ {2}(\/[^:]*):\s*$/.exec(line);
      if (p) path = p[1]!.replace(/\{(\w+)\}/g, ":$1");
      const m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
      if (m && path !== "") ops.push(`${m[1]!.toUpperCase()} ${path}`);
    }
    expect(ops.sort()).toEqual([...table, "GET /sync/status", "POST /stripe"].sort());
  });

  test("openapi servers use {orgSlug}.{apiHost} with placeholder defaults and no real host", () => {
    const text = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
    expect(text).toContain("https://{orgSlug}.{apiHost}/@{projectSlug}/extensions/stripe/v1");
    expect(text).toMatch(/orgSlug:\s*\n\s*default: "my-org"/);
    expect(text).toMatch(/apiHost:\s*\n\s*default: "api-host"/);
    expect(text).toMatch(/projectSlug:\s*\n\s*default: "my-project"/);
    expect(text).not.toContain("k9o.io");
  });

  test("the outbound routes are operator-jwt and PROJECT_ADMIN", () => {
    for (const r of ROUTES) {
      const e = eps.find((x) => x.method === r.method && x.path === r.path);
      expect([r.path, e?.auth, e?.min_role]).toEqual([r.path, "operator-jwt", "PROJECT_ADMIN"]);
    }
  });

  test("the bff registers exactly the declared paths", () => {
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerBff(bff, "stripe");
    registerRoutes(bff, ROUTES, () => mount().deps);
    expect([...bff.registeredPaths()].sort()).toEqual([...new Set(eps.map((e) => e.path))].sort());
  });

  test("the function registers the routes with the production wiring and the settings-gated ingest", () => {
    const main = readFileSync(new URL("../function/main.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(main).toContain("registerBff(");
    expect(main).toMatch(/registerRoutes\(\s*registry\.bff,\s*ROUTES,\s*makeDepsFor\(/);
    expect(main).toContain("ingestWithSettings(");
    expect(main).not.toMatch(/\bingestDelivery\(/);
  });

  test("the manifest names the role, the grant and the four settings, and no retired flag", () => {
    expect((manifest.requires ?? []).map((r) => [r.role, r.shape, r.issuer, r.destination_hosts])).toEqual([["stripe-api", "bearer", "stripe", ["api.stripe.com"]]]);
    expect(manifest.permissions.some((p) => p.domain === "egress" && p.action === "authenticated_send" && JSON.stringify(p.qualifier) === JSON.stringify(["stripe-api"]))).toBe(true);
    expect((manifest.install_config ?? []).map((c) => c.key).sort()).toEqual(["enabled_event_types", "outbound_api_rate_limit_per_minute", "payments_max_amount_minor_units", "payments_outbound_enabled"]);
    expect((manifest as { feature_flags?: unknown }).feature_flags).toBeUndefined();
    expect(manifest.version).toBe("1.5.3");
  });
});

describe("every route needs an operator with an admin role", () => {
  const CASES: Array<[string, string, unknown, Record<string, string>]> = [
    ["customers", "/customers", CUSTOMER_BODY, {}],
    ["payments", "/payment-intents", PI_BODY, {}],
    ["cancel", "/subscriptions/:subscription_id/cancel", null, { subscription_id: SID }],
  ];
  test("no operator is 401, an operator without the role is 403; nothing is sent or counted", async () => {
    for (const [name, path, body, params] of CASES) {
      const m = mount();
      const anon = await call(m, path, body, { params, operator: null });
      expect([name, anon.status, errCode(anon)]).toEqual([name, 401, "OPERATOR_REQUIRED"]);
      for (const roles of [[], ["PROJECT_VIEWER"], ["PROJECT_MEMBER"]]) {
        const low = await call(m, path, body, { params, operator: { ...ADMIN, roles } });
        expect([name, low.status, errCode(low)]).toEqual([name, 403, "FORBIDDEN"]);
      }
      expect(m.sent.length).toBe(0);
      expect(m.t.log.length).toBe(0);
    }
  });

  test("a method a path does not serve is 405; a body over 1 MiB is 413", async () => {
    expect((await call(mount(), "/customers", null, { method: "GET" })).status).toBe(405);
    const m = mount();
    const r = await call(m, "/customers", { ...CUSTOMER_BODY, name: "x".repeat(1024 * 1024 + 1) });
    expect([r.status, errCode(r)]).toEqual([413, "REQUEST_TOO_LARGE"]);
    expect(m.sent.length).toBe(0);
  });
});

describe("one Stripe call per route: exact url, method, headers and decoded body; answers from the allowlist", () => {
  test("POST /customers", async () => {
    const m = mount([json(200, CUS)]);
    const r = await call(m, "/customers", CUSTOMER_BODY);
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ id: "cus_ABCDEFGH12", livemode: false, created_at: new Date(1_790_000_000 * 1000).toISOString() });
    expect(m.sent.length).toBe(1);
    expect(m.sent[0]?.url).toBe("https://api.stripe.com/v1/customers");
    expect(m.sent[0]?.init.method).toBe("POST");
    expect(header(m.sent[0], "content-type")).toBe("application/x-www-form-urlencoded");
    expect(header(m.sent[0], "accept")).toBe("application/json");
    expect(header(m.sent[0], "idempotency-key")).toBe(KEY);
    expect(decoded(m.sent[0])).toEqual([["email", "a@example.com"], ["name", "A B"], ["metadata[order_id]", "6735"]]);
    expect(JSON.stringify(r.body)).not.toContain("SECRET");
    expect(m.audits).toEqual([{ route: "customers.create", status_class: "2xx" }]);
  });

  test("POST /payment-intents: a fixed automatic_payment_methods pair, and never confirm, payment_method or off_session", async () => {
    const m = mount([json(200, PI)]);
    const r = await call(m, "/payment-intents", PI_BODY);
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ id: "pi_ABCDEFGH12", status: "requires_payment_method", amount: 2000, currency: "usd", livemode: false });
    expect(m.sent[0]?.url).toBe("https://api.stripe.com/v1/payment_intents");
    expect(m.sent[0]?.init.method).toBe("POST");
    expect(header(m.sent[0], "idempotency-key")).toBe(KEY);
    expect(decoded(m.sent[0])).toEqual([["amount", "2000"], ["currency", "usd"], ["automatic_payment_methods[enabled]", "true"], ["customer", "cus_ABCDEFGH12"]]);
    const names = decoded(m.sent[0]).map(([n]) => n);
    for (const n of ["confirm", "payment_method", "off_session", "receipt_email", "metadata"]) expect(names.some((x) => x.startsWith(n))).toBe(false);
    expect(JSON.stringify(r.body)).not.toContain("client_secret");
    expect(JSON.stringify(r.body)).not.toContain("SECRET");
  });

  test("POST /subscriptions/:subscription_id/cancel: a DELETE with no body and no Idempotency-Key", async () => {
    const m = mount([json(200, SUB)]);
    const r = await call(m, "/subscriptions/:subscription_id/cancel", { idempotency_key: KEY }, { params: { subscription_id: SID } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id: SID, status: "canceled", canceled_at: new Date(1_790_000_100 * 1000).toISOString(), livemode: false });
    expect(m.sent[0]?.url).toBe(`https://api.stripe.com/v1/subscriptions/${SID}`);
    expect(m.sent[0]?.init.method).toBe("DELETE");
    expect(m.sent[0]?.init.body).toBeUndefined();
    expect(header(m.sent[0], "idempotency-key")).toBeUndefined();
    expect(header(m.sent[0], "content-type")).toBeUndefined();
    expect(JSON.stringify(r.body)).not.toContain("SECRET");
  });

  test("every request carries the pinned Stripe-Version, and no credential header", async () => {
    expect(STRIPE_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\.[a-z]+$/);
    for (const [path, body, params, ans] of [
      ["/customers", CUSTOMER_BODY, {}, CUS],
      ["/payment-intents", PI_BODY, {}, PI],
      ["/subscriptions/:subscription_id/cancel", null, { subscription_id: SID }, SUB],
    ] as Array<[string, unknown, Record<string, string>, unknown]>) {
      const m = mount([json(200, ans)]);
      await call(m, path, body, { params });
      expect([path, header(m.sent[0], "stripe-version")]).toEqual([path, STRIPE_VERSION]);
      expect(Object.keys(m.sent[0]?.init.headers ?? {}).map((k) => k.toLowerCase())).not.toContain("authorization");
      expect(header(m.sent[0], "stripe-account")).toBeUndefined();
    }
  });

  test("a Stripe-Version, host, url or setting name in a body changes nothing", async () => {
    const m = mount([json(200, CUS)]);
    await call(m, "/customers", { ...CUSTOMER_BODY, host: "evil.example", url: "https://evil.example/", "Stripe-Version": "1999-01-01", stripeVersion: "1999-01-01", payments_outbound_enabled: true, expand: ["x"], receipt_email: "x@y.z" });
    expect(m.sent[0]?.url).toBe("https://api.stripe.com/v1/customers");
    expect(header(m.sent[0], "stripe-version")).toBe(STRIPE_VERSION);
    expect(decoded(m.sent[0]).map(([n]) => n)).toEqual(["email", "name", "metadata[order_id]"]);
  });
});

describe("the form encoding", () => {
  test("values holding & = [ ] % + newline and unicode decode to exactly the expected pairs and add no parameter", async () => {
    const nasty = ["a&b=c", "x[y]", "100%", "p+q", "line1\nline2", "café ☃", "metadata[x]=y", "&confirm=true", "&amount=1"];
    for (const v of nasty) {
      const m = mount([json(200, CUS)]);
      await call(m, "/customers", { idempotency_key: KEY, name: v, metadata: { k: v } });
      expect(decoded(m.sent[0])).toEqual([["name", v], ["metadata[k]", v]]);
      expect(m.sent[0]?.init.body).not.toContain("confirm=true&");
      expect(m.sent[0]?.init.body?.split("&").length).toBe(2);
    }
  });

  test("the encoder writes the brackets of a nested name percent-encoded, and a decoder reads them back as the one name", () => {
    const body = encodeForm([["metadata[order_id]", "1"], ["automatic_payment_methods[enabled]", "true"]]);
    expect(body).toBe("metadata%5Border_id%5D=1&automatic_payment_methods%5Benabled%5D=true");
    expect([...new URLSearchParams(body).keys()]).toEqual(["metadata[order_id]", "automatic_payment_methods[enabled]"]);
  });

  test("the encoder refuses a name that is not a source constant or a metadata key, and a repeated name", () => {
    for (const n of ["a&b", "metadata[a][b]", "metadata[a&b]", "x=y", "Email", "metadata[..]", "metadata[a..b]", "metadata[.a]", "a b", ""]) {
      expect(() => encodeForm([[n, "v"]])).toThrow();
    }
    expect(() => encodeForm([["email", "a"], ["email", "b"]])).toThrow();
  });

  test("a metadata key with a bracket, ampersand, equals, percent, space or dot-dot form is refused before any call", async () => {
    for (const k of ["a[b]", "a]", "a&b", "a=b", "a%5Bb", "a b", "a+b", "..", "a..b", ".hidden", "", "x".repeat(41), "a\nb"]) {
      const m = mount();
      const r = await call(m, "/customers", { idempotency_key: KEY, metadata: { [k]: "v" } });
      expect([k, r.status, errCode(r)]).toEqual([k, 400, "K9O_VALIDATION_ERROR"]);
      expect(m.sent.length).toBe(0);
    }
  });

  test("more than 10 metadata keys, a value over 500 characters, a non-string value, or over 4 KB is refused", async () => {
    const eleven = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, "v"]));
    const ten = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, "v"]));
    for (const metadata of [eleven, { k: "x".repeat(501) }, { k: 1 }, { k: null }, ["a"], "s", Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, "x".repeat(500)]))]) {
      const m = mount();
      const r = await call(m, "/customers", { idempotency_key: KEY, metadata });
      expect([r.status, errCode(r)]).toEqual([400, "K9O_VALIDATION_ERROR"]);
      expect(m.sent.length).toBe(0);
    }
    const m = mount([json(200, CUS)]);
    expect((await call(m, "/customers", { idempotency_key: KEY, metadata: ten })).status).toBe(201);
    expect(decoded(m.sent[0]).length).toBe(10);
    const m2 = mount([json(200, CUS)]);
    expect((await call(m2, "/customers", { idempotency_key: KEY, metadata: { k: "x".repeat(500) } })).status).toBe(201);
  });

  test("email and name limits", async () => {
    for (const b of [{ email: "no-at" }, { email: "a@b.c d" }, { email: "a@b.c,d@e.f" }, { email: 5 }, { email: `${"a".repeat(65)}@x.io` }, { name: "" }, { name: "x".repeat(257) }, { name: 5 }]) {
      const m = mount();
      const r = await call(m, "/customers", { idempotency_key: KEY, ...b });
      expect([JSON.stringify(b).slice(0, 40), r.status]).toEqual([JSON.stringify(b).slice(0, 40), 400]);
      expect(m.sent.length).toBe(0);
    }
    const m = mount([json(200, CUS)]);
    expect((await call(m, "/customers", { idempotency_key: KEY })).status).toBe(201);
    expect(decoded(m.sent[0])).toEqual([]);
  });
});

describe("amount and currency", () => {
  test("0, -1, 1.5, a string, 1e3 as a string, MAX_SAFE_INTEGER+1, null and the cap plus one are refused; the cap is accepted", async () => {
    for (const amount of [0, -1, 1.5, "100", "1e3", Number.MAX_SAFE_INTEGER + 1, null, true, [1], CAP + 1, undefined]) {
      const m = mount();
      const r = await call(m, "/payment-intents", { ...PI_BODY, amount });
      expect([String(amount), r.status, errCode(r)]).toEqual([String(amount), 400, "K9O_VALIDATION_ERROR"]);
      expect(m.sent.length).toBe(0);
      expect(m.t.log.length).toBe(0);
    }
    for (const amount of [1, CAP]) {
      const m = mount([json(200, PI)]);
      expect((await call(m, "/payment-intents", { ...PI_BODY, amount })).status).toBe(201);
      expect(decoded(m.sent[0])[0]).toEqual(["amount", String(amount)]);
    }
  });

  test("the cap is the install's setting, never a body field", async () => {
    const m = mount([json(200, PI)], { settings: { ...SETTINGS, paymentsMaxAmountMinorUnits: 500 } });
    expect((await call(m, "/payment-intents", { ...PI_BODY, amount: 501, paymentsMaxAmountMinorUnits: 99999999, payments_max_amount_minor_units: 99999999 })).status).toBe(400);
    expect((await call(m, "/payment-intents", { ...PI_BODY, amount: 500 })).status).toBe(201);
  });

  test("the nine two-decimal currencies pass; others and upper case are refused", async () => {
    expect([...CURRENCIES]).toEqual(["usd", "eur", "gbp", "cad", "aud", "chf", "sek", "nok", "dkk"]);
    for (const currency of CURRENCIES) {
      const m = mount([json(200, PI)]);
      expect([currency, (await call(m, "/payment-intents", { ...PI_BODY, currency })).status]).toEqual([currency, 201]);
    }
    for (const currency of ["jpy", "kwd", "bhd", "USD", "Usd", "usd ", "xyz", "", 1, undefined]) {
      const m = mount();
      expect([String(currency), (await call(m, "/payment-intents", { ...PI_BODY, currency })).status]).toEqual([String(currency), 400]);
      expect(m.sent.length).toBe(0);
    }
  });

  test("customer_id must look like cus_ and 8 to 64 characters", async () => {
    for (const customer_id of ["cus_", "cus_short", "x_ABCDEFGH12", "cus_ABCDEFGH12&confirm=true", "cus_../..", 5]) {
      const m = mount();
      expect([String(customer_id), (await call(m, "/payment-intents", { ...PI_BODY, customer_id })).status]).toEqual([String(customer_id), 400]);
    }
    const m = mount([json(200, PI)]);
    expect((await call(m, "/payment-intents", { amount: 5, currency: "eur", idempotency_key: KEY })).status).toBe(201);
    expect(decoded(m.sent[0]).map(([n]) => n)).toEqual(["amount", "currency", "automatic_payment_methods[enabled]"]);
  });

  test("confirm, payment_method and off_session are refused in a body, even set to false, and nothing is sent or counted", async () => {
    for (const extra of [{ confirm: true }, { confirm: false }, { payment_method: "pm_card_visa" }, { payment_method: "" }, { off_session: true }, { off_session: false }]) {
      const m = mount();
      const r = await call(m, "/payment-intents", { ...PI_BODY, ...extra });
      expect([JSON.stringify(extra), r.status, errCode(r)]).toEqual([JSON.stringify(extra), 400, "K9O_VALIDATION_ERROR"]);
      expect(m.sent.length).toBe(0);
      expect(m.t.log.length).toBe(0);
    }
  });

  test("no body field other than the listed ones reaches a payment intent", async () => {
    const m = mount([json(200, PI)]);
    await call(m, "/payment-intents", { ...PI_BODY, receipt_email: "x@y.z", expand: ["customer"], capture_method: "manual", transfer_data: { destination: "acct_1" }, on_behalf_of: "acct_1", application_fee_amount: 1, metadata: { a: "b" }, description: "d" });
    expect(decoded(m.sent[0]).map(([n]) => n)).toEqual(["amount", "currency", "automatic_payment_methods[enabled]", "customer"]);
  });
});

describe("idempotency", () => {
  test("a missing, short, long or badly spelled key is refused on every POST with zero fetches", async () => {
    for (const idempotency_key of [undefined, "", "short", "x".repeat(15), "x".repeat(65), "has space 0123456789", "bad/char-0123456789", "bad\n0123456789abcdef", 12345678901234567, null, ["a".repeat(20)]]) {
      for (const [path, body] of [["/customers", CUSTOMER_BODY], ["/payment-intents", PI_BODY]] as const) {
        const m = mount();
        const r = await call(m, path, { ...body, idempotency_key });
        expect([path, String(idempotency_key), r.status, errCode(r)]).toEqual([path, String(idempotency_key), 400, "K9O_VALIDATION_ERROR"]);
        expect(m.sent.length).toBe(0);
        expect(m.t.log.length).toBe(0);
      }
    }
  });

  test("the 16 and 64 character keys are accepted, and the header equals the body field", async () => {
    for (const k of ["a".repeat(16), "A1._:-".repeat(10) + "abcd"]) {
      const m = mount([json(200, CUS)]);
      expect((await call(m, "/customers", { ...CUSTOMER_BODY, idempotency_key: k })).status).toBe(201);
      expect(header(m.sent[0], "idempotency-key")).toBe(k);
    }
  });

  test("a repeat sends the same header, and the extension keeps and generates none", async () => {
    const m = mount([json(200, CUS)]);
    await call(m, "/customers", CUSTOMER_BODY);
    await call(m, "/customers", CUSTOMER_BODY);
    expect(m.sent.map((s) => header(s, "idempotency-key"))).toEqual([KEY, KEY]);
    const src = readFileSync(new URL("../src/outbound.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/randomUUID|crypto\.|Math\.random/);
  });
});

describe("the two money routes are off until the install turns them on", () => {
  for (const [path, body, params] of [["/payment-intents", PI_BODY, {}], ["/subscriptions/:subscription_id/cancel", null, { subscription_id: SID }]] as Array<[string, unknown, Record<string, string>]>) {
    test(`${path}: off, unreadable, or enabled by the body: refused 403 with zero fetches and zero counter writes`, async () => {
      for (const settings of [{ ...SETTINGS, paymentsOutboundEnabled: false }, undefined]) {
        const m = mount([json(200, PI)], { settings });
        const r = await call(m, path, body, { params });
        expect([r.status, errCode(r)]).toEqual([403, "K9O_FEATURE_DISABLED"]);
        expect(m.sent.length).toBe(0);
        expect(m.t.log.length).toBe(0);
      }
      const m = mount([json(200, PI)], { settings: { ...SETTINGS, paymentsOutboundEnabled: false } });
      const extra = body === null ? { payments_outbound_enabled: true, paymentsOutboundEnabled: true } : { ...(body as object), payments_outbound_enabled: true, paymentsOutboundEnabled: true };
      expect((await call(m, path, extra, { params })).status).toBe(403);
      expect(m.sent.length).toBe(0);
    });
  }

  test("creating a customer does not need the money flag", async () => {
    const m = mount([json(200, CUS)], { settings: { ...SETTINGS, paymentsOutboundEnabled: false } });
    expect((await call(m, "/customers", CUSTOMER_BODY)).status).toBe(201);
  });

  test("a customer create with unreadable settings is refused 503", async () => {
    const m = mount([json(200, CUS)], { settings: undefined });
    const r = await call(m, "/customers", CUSTOMER_BODY);
    expect([r.status, errCode(r)]).toEqual([503, "settings_unavailable"]);
    expect(m.sent.length).toBe(0);
  });
});

describe("subscription id segments", () => {
  test("., .., a leading dot, an encoded form, a slash and a wrong prefix are refused before any call", async () => {
    for (const id of [".", "..", ".hidden", "sub_..", "sub_a/b", "sub_%2e%2e", "../x", "cus_ABCDEFGH12", "sub_short", "sub_" + "a".repeat(65), "", " sub_ABCDEFGH12", "sub_ABCDEFGH12?x=1"]) {
      const m = mount();
      const r = await call(m, "/subscriptions/:subscription_id/cancel", null, { params: { subscription_id: id } });
      expect([id, r.status, errCode(r)]).toEqual([id, 400, "K9O_VALIDATION_ERROR"]);
      expect(m.sent.length).toBe(0);
      expect(m.t.log.length).toBe(0);
    }
  });
});

describe("the rate ceiling", () => {
  test("a call is counted before it is sent; over the ceiling is 429 with nothing sent", async () => {
    const t = fakeTables();
    t.store.set(BUCKET, 2);
    const m = mount([json(200, CUS)], { tables: t, settings: { ...SETTINGS, outboundApiRateLimitPerMinute: 3 } });
    expect((await call(m, "/customers", CUSTOMER_BODY)).status).toBe(201);
    expect(t.store.get(BUCKET)).toBe(3);
    const r = await call(m, "/customers", CUSTOMER_BODY);
    expect([r.status, errCode(r)]).toEqual([429, "K9O_RATE_LIMITED"]);
    expect(m.sent.length).toBe(1);
  });

  test("a counter that cannot be read or written refuses the call", async () => {
    for (const f of [{ failQuery: true }, { failUpsert: true }]) {
      const m = mount([json(200, CUS)], { tables: fakeTables(f) });
      const r = await call(m, "/customers", CUSTOMER_BODY);
      expect([r.status, errCode(r)]).toEqual([503, "rate_counter_unavailable"]);
      expect(m.sent.length).toBe(0);
    }
  });

  test("-1 turns the ceiling off and touches no counter", async () => {
    const m = mount([json(200, CUS)], { settings: { ...SETTINGS, outboundApiRateLimitPerMinute: -1 } });
    expect((await call(m, "/customers", CUSTOMER_BODY)).status).toBe(201);
    expect(m.t.log.length).toBe(0);
  });

  test("a validation refusal is not counted", async () => {
    const m = mount();
    await call(m, "/customers", { ...CUSTOMER_BODY, idempotency_key: "x" });
    expect(m.t.log.length).toBe(0);
  });
});

describe("Stripe answers", () => {
  const case1 = async (answer: Response | Error) => {
    const m = mount([answer]);
    const r = await call(m, "/payment-intents", PI_BODY);
    return { m, r };
  };

  test("429 is 503 STRIPE_API_RATE_LIMITED, with no Retry-After echoed and no retry", async () => {
    const { m, r } = await case1(new Response("{}", { status: 429, headers: { "retry-after": "7" } }));
    expect([r.status, errCode(r)]).toEqual([503, "STRIPE_API_RATE_LIMITED"]);
    expect(JSON.stringify(r.body)).not.toContain("7");
    expect(m.sent.length).toBe(1);
  });

  test("404 is 404 STRIPE_OBJECT_NOT_FOUND", async () => {
    const { r } = await case1(json(404, { error: { message: "No such customer: 'cus_SECRET'" } }));
    expect([r.status, errCode(r)]).toEqual([404, "STRIPE_OBJECT_NOT_FOUND"]);
    expect(JSON.stringify(r.body)).not.toContain("SECRET");
  });

  test("400 is one fixed K9O_VALIDATION_ERROR, and Stripe's message and code are never echoed", async () => {
    const { r } = await case1(json(400, { error: { type: "idempotency_error", code: "SECRETCODE", message: "SECRET message" } }));
    expect([r.status, errCode(r)]).toEqual([400, "K9O_VALIDATION_ERROR"]);
    expect(JSON.stringify(r.body)).not.toContain("SECRET");
  });

  test("409 is K9O_STATE_CONFLICT request_in_progress, one attempt", async () => {
    const { m, r } = await case1(json(409, { error: { message: "SECRET" } }));
    expect([r.status, errCode(r)]).toEqual([409, "K9O_STATE_CONFLICT"]);
    expect((r.body as { error: { context: unknown } }).error.context).toEqual({ reason: "request_in_progress" });
    expect(m.sent.length).toBe(1);
  });

  test("401, 402, 403, 410 and another 4xx are 502 K9O_UPSTREAM_UNAVAILABLE with the status only", async () => {
    for (const status of [401, 402, 403, 410, 418, 422]) {
      const { r } = await case1(json(status, { error: { message: "SECRET" } }));
      expect([status, r.status, errCode(r)]).toEqual([status, 502, "K9O_UPSTREAM_UNAVAILABLE"]);
      expect((r.body as { error: { context: unknown } }).error.context).toEqual({ status });
      expect(JSON.stringify(r.body)).not.toContain("SECRET");
    }
  });

  test("a 5xx, a transport failure and an unreadable 2xx are 502 with outcome unknown, and are not retried", async () => {
    for (const answer of [json(500, {}), json(503, {}), new Error("socket"), new Response("not json", { status: 200 }), json(200, [1])]) {
      const { m, r } = await case1(answer);
      expect(r.status).toBe(502);
      expect(errCode(r)).toBe("K9O_UPSTREAM_UNAVAILABLE");
      expect((r.body as { error: { context: { outcome?: string } } }).error.context.outcome).toBe("unknown");
      expect(m.sent.length).toBe(1);
    }
  });

  test("a 5xx on the cancel route says the outcome is unknown too", async () => {
    const m = mount([json(500, {})]);
    const r = await call(m, "/subscriptions/:subscription_id/cancel", null, { params: { subscription_id: SID } });
    expect((r.body as { error: { context: { outcome?: string } } }).error.context.outcome).toBe("unknown");
  });

  test("an unbound role (core refuses the send) is 409 K9O_STATE_CONFLICT credential_not_bound, one attempt, no retry", async () => {
    const { m, r } = await case1(new KErr("K9O_CREDENTIAL_ROLE_UNBOUND", { role: "stripe-api" }));
    expect([r.status, errCode(r)]).toEqual([409, "K9O_STATE_CONFLICT"]);
    expect((r.body as { error: { context: unknown } }).error.context).toEqual({ reason: "credential_not_bound" });
    expect(m.sent.length).toBe(1);
    expect(m.audits[0]?.status_class).toBe("unsent");
  });

  test("any other core refusal is an upstream failure, not the unbound answer", async () => {
    for (const code of ["K9O_CREDENTIAL_ROLE_UNDECLARED", "K9O_STATE_CONFLICT"]) {
      const { r } = await case1(new KErr(code));
      expect([code, r.status, errCode(r)]).toEqual([code, 502, "K9O_UPSTREAM_UNAVAILABLE"]);
    }
  });

  test("through credentialsFetch: the role is stripe-api, no credential header is added, and core's refusal reaches the route", async () => {
    const seen: Array<{ role: string; req: { method: string; url: string; headers?: Record<string, string>; body?: string } }> = [];
    const send = credentialsFetch({
      async send(role, req) {
        seen.push({ role, req });
        return { status: 200, headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify(CUS)) };
      },
    });
    const m = mount();
    m.deps.fetch = send;
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerRoutes(bff, ROUTES, () => m.deps);
    const r = await bff.dispatch({ path: "/customers", params: {}, method: "POST", query: {}, headers: {}, body: CUSTOMER_BODY, operator: ADMIN }, ctx);
    expect(r.status).toBe(201);
    expect(seen[0]?.role).toBe("stripe-api");
    expect(seen[0]?.req.url).toBe("https://api.stripe.com/v1/customers");
    expect(Object.keys(seen[0]?.req.headers ?? {}).map((k) => k.toLowerCase())).not.toContain("authorization");
  });

  test("the audit event carries the route name and status class only, and its failure never changes the answer", async () => {
    expect(Object.keys(outboundCallPayload({ route: "customers.create", status_class: "2xx", id: "cus_1", amount: 5, email: "a@b.c" } as never)).sort()).toEqual(["route", "status_class"]);
    const m = mount([json(200, CUS)], { audit: async () => { throw new Error("audit down"); } });
    expect((await call(m, "/customers", CUSTOMER_BODY)).status).toBe(201);
  });
});

describe("parseSettings", () => {
  const good = { payments_outbound_enabled: false, payments_max_amount_minor_units: 100000, enabled_event_types: ["charge_refunded"], outbound_api_rate_limit_per_minute: 60 };
  test("reads the four values", () => {
    expect(parseSettings(good)).toEqual({ paymentsOutboundEnabled: false, paymentsMaxAmountMinorUnits: 100000, enabledEventTypes: ["charge.refunded"], outboundApiRateLimitPerMinute: 60 });
  });
  test("any missing or out of bounds value is unreadable", () => {
    for (const bad of [
      { ...good, payments_outbound_enabled: "yes" }, { ...good, payments_max_amount_minor_units: 0 }, { ...good, payments_max_amount_minor_units: 100000000 },
      { ...good, payments_max_amount_minor_units: 1.5 }, { ...good, enabled_event_types: ["nope"] }, { ...good, enabled_event_types: ["charge.refunded"] }, { ...good, enabled_event_types: ["__proto__"] }, { ...good, enabled_event_types: "x" },
      { ...good, outbound_api_rate_limit_per_minute: 0 }, { ...good, outbound_api_rate_limit_per_minute: 100001 }, { payments_outbound_enabled: true },
    ]) expect(parseSettings(bad as never)).toBeUndefined();
  });
});

describe("a path parameter that is absent", () => {
  test("subscriptions.cancel is refused with 400 and sends nothing", async () => {
    const wrong: Array<Record<string, string>> = [{}, { subscriptionId: SID }];
    for (const params of wrong) {
      const m = mount();
      const r = await call(m, "/subscriptions/:subscription_id/cancel", null, { params });
      expect([r.status, m.sent.length]).toEqual([400, 0]);
    }
  });
});
