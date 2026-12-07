/**
 * The `enabled_event_types` setting at the ingest: an unlisted event type is acknowledged and dropped, and the only write is an
 * integer count per event type. A setting that cannot be read throws before anything is written, so the gateway retries.
 */
import { describe, expect, test } from "bun:test";
import { DROPPED_TABLE, OTHER_EVENT_KEY, ingestWithSettings, type IngestTables } from "../src/ingest.ts";
import { configSettingsReader } from "../function/config-reader.ts";

type Row = Record<string, unknown>;

function fakeTables(opts: { failQuery?: boolean } = {}) {
  const store = new Map<string, Row[]>();
  const writes: Array<{ table: string; row: Row }> = [];
  const tables: IngestTables = {
    async upsert(name, row, o) {
      writes.push({ table: name, row });
      const rows = store.get(name) ?? [];
      const key = o?.conflictTarget ?? [];
      const i = rows.findIndex((r) => key.length > 0 && key.every((k) => r[k] === row[k]));
      if (i >= 0) rows[i] = row;
      else rows.push(row);
      store.set(name, rows);
      return { rowCount: 1 };
    },
    async query(name, filter) {
      if (opts.failQuery) throw new Error("db down");
      return { rows: (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v)) };
    },
  };
  return { tables, store, writes };
}

const cust = (type: string, extra: Row = {}) => ({ id: `evt_${Math.random().toString(36).slice(2, 10)}`, type, livemode: false, data: { object: { id: "cus_1", email: "a@example.com", ...extra } } });
const delivery = (obj: Row) => ({ deliveryId: "gw", body: JSON.stringify(obj), json: obj });
const enabled = (...t: string[]) => async () => t;

describe("ingestWithSettings", () => {
  test("a listed type is ingested as before, and a delivery with no account is keyed on `direct`", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestWithSettings(delivery(cust("customer.created")), tables, enabled("customer.created"));
    expect(r).toMatchObject({ status: "applied", event_type: "customer.created" });
    expect(store.get("stripe_customers")?.[0]?.["connected_account"]).toBe("direct");
    expect(store.get("stripe_sync_state")?.[0]).toMatchObject({ connected_account: "direct" });
    expect(store.has(DROPPED_TABLE)).toBe(false);
  });

  test("an unlisted type is acknowledged and dropped: the only write is the integer count", async () => {
    const { tables, store, writes } = fakeTables();
    const r = await ingestWithSettings(delivery(cust("customer.created")), tables, enabled("charge.refunded"));
    expect(r).toEqual({ status: "dropped", event_type: "customer.created" });
    expect(writes).toEqual([{ table: DROPPED_TABLE, row: { event_type: "customer.created", count: 1 } }]);
    expect([...store.keys()]).toEqual([DROPPED_TABLE]);
  });

  test("the count is one row per event type, incremented, never a row per delivery", async () => {
    const { tables, store } = fakeTables();
    for (let i = 0; i < 3; i++) await ingestWithSettings(delivery(cust("customer.created")), tables, enabled());
    await ingestWithSettings(delivery(cust("charge.refunded")), tables, enabled());
    expect(store.get(DROPPED_TABLE)).toEqual([{ event_type: "customer.created", count: 3 }, { event_type: "charge.refunded", count: 1 }]);
  });

  test("an unknown, missing or hostile type counts under `other`: the body cannot create rows", async () => {
    const { tables, store } = fakeTables();
    for (const type of ["review.opened", "x2", "__proto__", "account.application.deauthorized"]) await ingestWithSettings(delivery(cust(type)), tables, enabled("charge.refunded"));
    await ingestWithSettings(delivery({ id: "evt_1", data: {} }), tables, enabled("charge.refunded"));
    await ingestWithSettings({ deliveryId: "gw", body: "not json" }, tables, enabled("charge.refunded"));
    expect(store.get(DROPPED_TABLE)).toEqual([{ event_type: OTHER_EVENT_KEY, count: 6 }]);
  });

  test("a type outside the fourteen is never ingested, even when the setting somehow lists it", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestWithSettings(delivery(cust("review.opened")), tables, enabled("review.opened"));
    expect(r.status).toBe("applied");
    expect(store.has("stripe_customers")).toBe(false);
  });

  test("settings that cannot be read throw before anything is written", async () => {
    const { tables, writes } = fakeTables();
    await expect(ingestWithSettings(delivery(cust("customer.created")), tables, async () => undefined)).rejects.toThrow(/settings_unavailable/);
    await expect(ingestWithSettings(delivery(cust("customer.created")), tables, async () => { throw new Error("x"); })).rejects.toThrow();
    expect(writes).toEqual([]);
  });

  test("a count that cannot be written throws, so the gateway retries", async () => {
    const { tables } = fakeTables({ failQuery: true });
    await expect(ingestWithSettings(delivery(cust("customer.created")), tables, enabled())).rejects.toThrow();
  });
});

describe("the settings read (function/config-reader.ts)", () => {
  const client = { baseUrl: "https://api.example.test", projectSlug: "p", extensionSlug: "stripe", pluginToken: "tok" };
  const values = { payments_outbound_enabled: true, payments_max_amount_minor_units: 5000, enabled_event_types: ["charge_refunded"], outbound_api_rate_limit_per_minute: 30 };
  const reader = (res: { status: number; body?: unknown } | Error, seen: string[] = []) =>
    configSettingsReader(client, (async (url: string) => {
      seen.push(url);
      if (res instanceof Error) throw res;
      return { status: res.status, json: async () => res.body };
    }) as never);

  test("a 200 with all four values is read from the install's own config route; the setting's underscore values map to Stripe's dotted types", async () => {
    const seen: string[] = [];
    expect(await reader({ status: 200, body: { data: { values } } }, seen).read()).toEqual({ paymentsOutboundEnabled: true, paymentsMaxAmountMinorUnits: 5000, enabledEventTypes: ["charge.refunded"], outboundApiRateLimitPerMinute: 30 });
    expect(seen).toEqual(["https://api.example.test/@p/extensions/stripe/config"]);
  });

  test("every failure is unreadable: non-200, needsReview, a missing value, a throw", async () => {
    for (const res of [
      { status: 500 }, { status: 404, body: {} }, { status: 200, body: { data: { values, needsReview: true } } },
      { status: 200, body: { data: { values: { ...values, enabled_event_types: undefined } } } }, { status: 200, body: { data: { values: { ...values, payments_max_amount_minor_units: undefined } } } },
      { status: 200, body: {} }, { status: 200, body: { data: null } }, new Error("net"),
    ]) expect(await reader(res as never).read()).toBeUndefined();
  });
});
