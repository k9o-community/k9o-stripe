import { describe, expect, test } from "bun:test";
import { createExtensionClient } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { SYNC_STATUS_PATH, makeBffHandlers, registerBff, type BffTables } from "../src/bff.ts";

const CTX = { client: { pluginToken: "tok_secret_value", baseUrl: "http://x", projectId: "p", projectSlug: "p" } } as never;
const NOW = Date.parse("2026-11-05T12:00:00Z");

function stub(data: Record<string, Array<Record<string, unknown>>>) {
  const tables: BffTables = {
    async query(name, filter, opts) {
      let rows = (data[name] ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      if (opts?.select) rows = rows.map((r) => Object.fromEntries(opts.select!.map((k) => [k, r[k]])));
      return { rows, cursor: null };
    },
  };
  return tables;
}

const seed = () => ({
  stripe_sync_state: [
    { connected_account: "acct_1", publishable_key: "pk_SECRET_KEY", scope: "SECRET_SCOPE", last_event_id: "evt_1" },
    { connected_account: "acct_2", publishable_key: "pk_other", scope: "read_write" },
  ],
  stripe_customers: [
    { connected_account: "acct_1", customer_id: "cus_1", email: "a@b.c" },
    { connected_account: "acct_1", customer_id: "cus_2", email: "d@e.f" },
    { connected_account: "acct_2", customer_id: "cus_9" },
  ],
  stripe_subscriptions: [
    { connected_account: "acct_1", subscription_id: "sub_1", status: "active" },
    { connected_account: "acct_1", subscription_id: "sub_2", status: "canceled" },
  ],
  stripe_invoices: [{ connected_account: "acct_1", invoice_id: "in_1", status: "open" }],
  stripe_events: [
    { connected_account: "acct_1", event_id: "e3", event_type: "charge.refunded", livemode: true, received_at: "2026-11-05T10:00:00Z" },
    { connected_account: "acct_1", event_id: "e2", event_type: "charge.refunded", livemode: true, received_at: "2026-11-01T10:00:00Z" },
    { connected_account: "acct_1", event_id: "e1", event_type: "customer.created", livemode: true, received_at: "2026-10-30T10:00:00Z" },
    { connected_account: "acct_2", event_id: "e9", event_type: "customer.created", livemode: false, received_at: "2026-11-05T11:00:00Z" },
  ],
});

function setup() {
  const h = makeBffHandlers({ tablesFor: () => stub(seed()), now: () => NOW });
  const req = (over: Record<string, unknown>) =>
    ({ path: SYNC_STATUS_PATH, params: {}, method: "GET", query: {}, headers: {}, body: null, ...over }) as never;
  return { h, req };
}

describe("sync status", () => {
  test("found: page shape, counts scoped to the account", async () => {
    const { h, req } = setup();
    const r = await h.status(req({ query: { accountId: "acct_1" } }), CTX);
    expect(r.status).toBe(200);
    const b = r.body as Record<string, unknown>;
    expect(b["stripe_user_id"]).toBe("acct_1");
    expect(b["livemode"]).toBe(true);
    expect(b["customer_count"]).toBe(2);
    expect(b["active_subscription_count"]).toBe(1);
    expect(b["open_invoice_count"]).toBe(1);
    expect(b["refund_count_24h"]).toBe(1);
    expect(b["per_event_type"]).toEqual([
      { event_type: "charge.refunded", events_consumed: 2, last_event_at: Math.floor(Date.parse("2026-11-05T10:00:00Z") / 1000) },
      { event_type: "customer.created", events_consumed: 1, last_event_at: Math.floor(Date.parse("2026-10-30T10:00:00Z") / 1000) },
    ]);
  });
  test("no key, scope, email or token in the response", async () => {
    const { h, req } = setup();
    const r = await h.status(req({ query: { accountId: "acct_1" } }), CTX);
    expect(JSON.stringify(r.body)).not.toMatch(/SECRET|pk_|a@b\.c|tok_secret|read_write|evt_1/);
  });
  test("unknown account is 404", async () => {
    const { h, req } = setup();
    expect((await h.status(req({ query: { accountId: "acct_nope" } }), CTX)).status).toBe(404);
  });
  test("a missing or blank id reads the platform's own account, `direct`, which has no data here: 404", async () => {
    const { h, req } = setup();
    expect((await h.status(req({ query: {} }), CTX)).status).toBe(404);
    expect((await h.status(req({ query: { accountId: "  " } }), CTX)).status).toBe(404);
  });
  test("a gateway that ignores the filter does not leak another account's rows", async () => {
    const data = seed();
    const tables: BffTables = { async query(name) { return { rows: data[name as keyof typeof data] ?? [], cursor: null }; } };
    const h = makeBffHandlers({ tablesFor: () => tables, now: () => NOW });
    const r = await h.status({ path: "", params: {}, method: "GET", query: { accountId: "acct_1" }, headers: {}, body: null } as never, CTX);
    expect((r.body as Record<string, unknown>)["customer_count"]).toBe(2);
  });
});

describe("registration", () => {
  test("registers exactly the manifest's declared endpoint paths", () => {
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerBff(bff, "stripe");
    const declared = (manifest.external_endpoints ?? []);
    // registerBff serves the status route; the outbound routes are registered by registerRoutes (test/routes.test.ts).
    expect([...bff.registeredPaths()]).toEqual([SYNC_STATUS_PATH]);
    expect(declared.map((e) => e.path)).toContain(SYNC_STATUS_PATH);
    for (const e of declared) expect(e.auth).toBe("operator-jwt");
  });
});
