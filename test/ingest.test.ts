import { describe, expect, test } from "bun:test";
import { buildSyncStatus } from "../src/bff.ts";
import { ingestDelivery, ledgerPayload, rowWithKey, type IngestTables } from "../src/ingest.ts";

type Row = Record<string, unknown>;

/** In-memory `tables` honouring the conflict target, with an injectable failure. */
function fakeTables(opts: { failOn?: string } = {}) {
  const store = new Map<string, Row[]>();
  const calls: string[] = [];
  const tables: IngestTables = {
    async upsert(name, row, o) {
      calls.push(name);
      if (opts.failOn === name) throw new Error(`boom:${name}`);
      const rows = store.get(name) ?? [];
      const key = o?.conflictTarget ?? [];
      const i = rows.findIndex((r) => key.length > 0 && key.every((k) => r[k] === row[k]));
      if (i >= 0) rows[i] = row;
      else rows.push(row);
      store.set(name, rows);
      return { rowCount: 1 };
    },
    async query(name, filter) {
      const rows = (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      return { rows };
    },
  };
  return { tables, store, calls };
}

const customerEvent = {
  id: "evt_1",
  type: "customer.created",
  account: "acct_1",
  livemode: false,
  data: { object: { id: "cus_1", email: "a@b.co", name: "A", livemode: false, currency: "usd", delinquent: false, created: 1700000000 } },
};
const delivery = (obj: unknown, deliveryId = "d1") => ({ deliveryId, body: JSON.stringify(obj), json: obj });

describe("ingestDelivery", () => {
  test("applies a customer event: entity row then ledger row, ledger last", async () => {
    const { tables, store, calls } = fakeTables();
    const r = await ingestDelivery(delivery(customerEvent), tables, 1_700_000_100_000);
    expect(r).toEqual({
      status: "applied",
      event_id: "evt_1",
      event_type: "customer.created",
      tables_written: ["stripe_customers", "stripe_sync_state", "stripe_events"],
    });
    expect(calls).toEqual(["stripe_customers", "stripe_sync_state", "stripe_events"]);
    expect(store.get("stripe_customers")?.[0]).toMatchObject({
      connected_account: "acct_1",
      customer_id: "cus_1",
      email: "a@b.co",
      created_at_stripe: 1700000000,
    });
    expect(store.get("stripe_events")?.[0]).toMatchObject({ event_id: "evt_1", event_type: "customer.created" });
    expect(JSON.stringify(store.get("stripe_events")?.[0]?.["payload"])).not.toContain("a@b.co");
  });

  test("the same signed body twice has one effect (duplicate on the second)", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(delivery(customerEvent), tables);
    const second = await ingestDelivery(delivery(customerEvent, "d2-different-delivery-id"), tables);
    expect(second).toEqual({ status: "duplicate", event_id: "evt_1" });
    expect(store.get("stripe_customers")?.length).toBe(1);
    expect(store.get("stripe_events")?.length).toBe(1);
  });

  test("a failure after the entity upsert leaves no ledger row, so the retry re-applies and completes", async () => {
    const failing = fakeTables({ failOn: "stripe_events" });
    await expect(ingestDelivery(delivery(customerEvent), failing.tables)).rejects.toThrow("boom:stripe_events");
    expect(failing.store.get("stripe_events")).toBeUndefined();
    expect(failing.store.get("stripe_customers")?.length).toBe(1);

    // retry against the same store with the failure cleared
    const retry = fakeTables();
    retry.store.set("stripe_customers", failing.store.get("stripe_customers") ?? []);
    const r = await ingestDelivery(delivery(customerEvent), retry.tables);
    expect(r.status).toBe("applied");
    expect(retry.store.get("stripe_customers")?.length).toBe(1);
    expect(retry.store.get("stripe_events")?.length).toBe(1);
  });

  test("subscription, invoice and payment_intent events land in their own tables", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(
      delivery({ id: "evt_s", type: "customer.subscription.updated", account: "", livemode: true, data: { object: { id: "sub_1", customer: "cus_1", status: "active", current_period_start: 1, current_period_end: 2, collection_method: "charge_automatically", created: 3 } } }),
      tables,
    );
    await ingestDelivery(
      delivery({ id: "evt_i", type: "invoice.payment_succeeded", livemode: true, data: { object: { id: "in_1", customer: "cus_1", subscription: "sub_1", status: "paid", amount_due: 100, amount_paid: 100, amount_remaining: 0, currency: "usd", created: 4 } } }),
      tables,
    );
    await ingestDelivery(
      delivery({ id: "evt_p", type: "payment_intent.succeeded", livemode: true, data: { object: { id: "pi_1", customer: "cus_1", status: "succeeded", amount: 100, amount_received: 100, currency: "usd", payment_method_types: ["card"], created: 5 } } }),
      tables,
    );
    expect(store.get("stripe_subscriptions")?.[0]).toMatchObject({ subscription_id: "sub_1", connected_account: "direct", status: "active" });
    expect(store.get("stripe_invoices")?.[0]).toMatchObject({ invoice_id: "in_1", subscription_id: "sub_1", amount_paid: 100 });
    expect(store.get("stripe_payment_intents")?.[0]).toMatchObject({ payment_intent_id: "pi_1", payment_method_types: ["card"] });
    expect(store.get("stripe_events")?.length).toBe(3);
  });

  test("an unknown event type is ledgered with no entity row", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestDelivery(delivery({ id: "evt_u", type: "some.future.event", livemode: false, data: { object: {} } }), tables);
    expect(r).toMatchObject({ status: "applied", tables_written: ["stripe_sync_state", "stripe_events"] });
    expect(store.get("stripe_customers")).toBeUndefined();
  });

  test("a body with no id falls back to the gateway deliveryId", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestDelivery(delivery({ type: "customer.created", data: { object: { id: "cus_9" } } }, "dlv_fallback"), tables);
    expect(r).toMatchObject({ status: "applied", event_id: "dlv_fallback" });
    expect(store.get("stripe_events")?.[0]).toMatchObject({ event_id: "dlv_fallback" });
  });

  test("a signed body that is not a JSON object is acknowledged and ignored, never thrown", async () => {
    const { tables, calls } = fakeTables();
    expect(await ingestDelivery({ deliveryId: "d", body: "not json" }, tables)).toEqual({
      status: "ignored",
      reason: "body is not a JSON object",
    });
    expect(await ingestDelivery({ deliveryId: "d", body: "[1,2]", json: [1, 2] }, tables)).toMatchObject({ status: "ignored" });
    expect(calls).toEqual([]);
  });

  test("reads and writes no secret: only stripe_* tables are touched", async () => {
    const { tables, calls } = fakeTables();
    await ingestDelivery(delivery(customerEvent), tables);
    expect(calls.every((c) => c.startsWith("stripe_"))).toBe(true);
  });
});

describe("ingest writes the account's sync state", () => {
  const evt = (id: string, account: string) => ({ ...customerEvent, id, account });
  const T1 = Date.parse("2026-11-05T10:00:00Z");
  const T2 = Date.parse("2026-11-05T11:00:00Z");

  test("the first delivery creates the row, keyed by account, with no secret column", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(delivery(evt("evt_a", "acct_1")), tables, T1);
    expect(store.get("stripe_sync_state")).toEqual([
      { connected_account: "acct_1", last_event_id: "evt_a", last_event_received: "2026-11-05T10:00:00.000Z" },
    ]);
  });

  test("a later delivery updates the same row", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(delivery(evt("evt_a", "acct_1")), tables, T1);
    await ingestDelivery(delivery(evt("evt_b", "acct_1"), "d2"), tables, T2);
    expect(store.get("stripe_sync_state")).toEqual([
      { connected_account: "acct_1", last_event_id: "evt_b", last_event_received: "2026-11-05T11:00:00.000Z" },
    ]);
  });

  test("a duplicate delivery is a no-op on the row", async () => {
    const { tables, store, calls } = fakeTables();
    await ingestDelivery(delivery(evt("evt_a", "acct_1")), tables, T1);
    const before = JSON.stringify(store.get("stripe_sync_state"));
    const n = calls.length;
    expect((await ingestDelivery(delivery(evt("evt_a", "acct_1"), "d2"), tables, T2)).status).toBe("duplicate");
    expect(JSON.stringify(store.get("stripe_sync_state"))).toBe(before);
    expect(calls.length).toBe(n);
  });

  test("an empty or missing account id is the platform's own account: its row is keyed `direct`", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestDelivery(delivery(evt("evt_a", "")), tables, T1);
    expect(r).toMatchObject({ status: "applied" });
    expect(store.get("stripe_sync_state")).toEqual([{ connected_account: "direct", last_event_id: "evt_a", last_event_received: "2026-11-05T10:00:00.000Z" }]);
  });

  test("a failure on the ledger write leaves the retry to re-apply the sync row idempotently", async () => {
    const failing = fakeTables({ failOn: "stripe_events" });
    await expect(ingestDelivery(delivery(evt("evt_a", "acct_1")), failing.tables, T1)).rejects.toThrow();
    expect(failing.store.get("stripe_sync_state")?.length).toBe(1);
    const retry = fakeTables();
    retry.store.set("stripe_sync_state", failing.store.get("stripe_sync_state") ?? []);
    await ingestDelivery(delivery(evt("evt_a", "acct_1")), retry.tables, T2);
    expect(retry.store.get("stripe_sync_state")?.length).toBe(1);
  });

  test("the status handler reads what ingest wrote (round trip)", async () => {
    const { tables, store } = fakeTables();
    const reader = {
      async query(name: string, filter?: Record<string, unknown>) {
        const rows = (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
        return { rows, cursor: null };
      },
    };
    expect(await buildSyncStatus(reader, "acct_1", T2)).toBeNull();
    await ingestDelivery(delivery(evt("evt_a", "acct_1")), tables, T1);
    const view = await buildSyncStatus(reader, "acct_1", T2);
    expect(view).toMatchObject({ stripe_user_id: "acct_1", customer_count: 1 });
    expect(view?.per_event_type).toEqual([{ event_type: "customer.created", events_consumed: 1, last_event_at: Math.floor(T1 / 1000) }]);
    expect(await buildSyncStatus(reader, "acct_2", T2)).toBeNull();
  });
});

describe("the event ledger keeps ids and types, not the event body", () => {
  test("ledgerPayload drops everything but id, type, object and object_id", () => {
    const body = {
      id: "evt_1",
      type: "customer.created",
      data: { object: { id: "cus_1", object: "customer", email: "a@example.com", name: "A B" } },
    };
    expect(ledgerPayload(body)).toEqual({ id: "evt_1", type: "customer.created", object: "customer", object_id: "cus_1" });
    expect(JSON.stringify(ledgerPayload(body))).not.toContain("example.com");
  });
  test("a body with no data.object yields nulls, never the body", () => {
    expect(ledgerPayload({ id: "evt_2", type: "x", extra: "secret" })).toEqual({ id: "evt_2", type: "x", object: null, object_id: null });
  });
});

describe("a gateway whose tables.query ignores the filter", () => {
  /** Returns every stored row regardless of the filter. */
  function ignoringFilter() {
    const base = fakeTables();
    const tables: IngestTables = {
      upsert: base.tables.upsert,
      async query(name) {
        return { rows: base.store.get(name) ?? [] };
      },
    };
    return { ...base, tables };
  }

  test("a brand-new event is applied even though query returns a row with another key", async () => {
    const { tables, store } = ignoringFilter();
    store.set("stripe_events", [{ event_id: "evt_other" }]);
    const r = await ingestDelivery(delivery(customerEvent), tables);
    expect(r.status).toBe("applied");
    expect(store.get("stripe_customers")?.length).toBe(1);
    expect(store.get("stripe_events")?.map((e) => e["event_id"])).toEqual(["evt_other", "evt_1"]);
  });

  test("an already-ledgered event is a duplicate when its key is among the returned rows", async () => {
    const { tables, store } = ignoringFilter();
    store.set("stripe_events", [{ event_id: "evt_other" }, { event_id: "evt_1" }]);
    expect(await ingestDelivery(delivery(customerEvent), tables)).toEqual({ status: "duplicate", event_id: "evt_1" });
    expect(store.get("stripe_customers")).toBeUndefined();
  });

  test("rowWithKey requires every filter column to match", () => {
    expect(rowWithKey([{ a: 1, b: 2 }], { a: 1, b: 3 })).toBeNull();
    expect(rowWithKey([{ a: 1, b: 2 }], { a: 1, b: 2 })).toEqual({ a: 1, b: 2 });
  });
});
