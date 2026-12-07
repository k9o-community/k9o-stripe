import { describe, expect, test } from "bun:test";
import { extractCustomerRow, type NormalisedEvent } from "../src/webhook.ts";
import { ingestDelivery, type IngestTables } from "../src/ingest.ts";

// Every path that stores an email address stores it trimmed and lower-cased, so an erasure that looks it up finds it.
const RAW = "  Alice.Doe@ACME.Example  ";
const NORM = "alice.doe@acme.example";

describe("email normalisation: stripe_customers.email is stored trimmed and lower-cased", () => {
  test("extractCustomerRow normalises the email", () => {
    const ev = {
      eventType: "customer.updated", connectedAccountId: "acct_1", receivedAtMs: 1,
      resource: { id: "cus_1", email: RAW, name: "Alice", livemode: false, created: 1 },
    } as unknown as NormalisedEvent;
    expect(extractCustomerRow(ev)!.email).toBe(NORM);
  });

  test("a delivered customer.created is stored with the normalised email", async () => {
    const stored: Array<{ table: string; row: Record<string, unknown> }> = [];
    const tables: IngestTables = {
      async upsert(table, row) { stored.push({ table, row: row as Record<string, unknown> }); return { rowCount: 1 }; },
      async query() { return { rows: [] }; },
    };
    const body = { id: "evt_9", type: "customer.created", account: "acct_1", livemode: false, data: { object: { id: "cus_9", email: RAW, name: "A", livemode: false, currency: "usd", created: 1 } } };
    await ingestDelivery({ deliveryId: "d9", body: JSON.stringify(body), json: body }, tables, 1_700_000_100_000);
    expect(stored.find((s) => s.table === "stripe_customers")!.row["email"]).toBe(NORM);
  });
});

describe("email on subscriptions, invoices and payment intents: normalised, and the cus_ id is kept only with a known email", () => {
  function run(seedCustomers: Array<Record<string, unknown>>, evt: unknown) {
    const stored: Array<{ table: string; row: Record<string, unknown> }> = [];
    const tables: IngestTables = {
      async upsert(table, row) { stored.push({ table, row: row as Record<string, unknown> }); return { rowCount: 1 }; },
      async query(table, filter) {
        const rows = table === "stripe_customers" ? seedCustomers.filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v)) : [];
        return { rows };
      },
    };
    return ingestDelivery({ deliveryId: "d", body: JSON.stringify(evt), json: evt }, tables, 1_700_000_100_000).then(() => stored);
  }
  const inv = { id: "evt_i", type: "invoice.finalized", account: "acct_1", livemode: false, data: { object: { id: "in_1", customer: "cus_1", customer_email: RAW, status: "open", created: 1 } } };
  const pi = { id: "evt_p", type: "payment_intent.succeeded", account: "acct_1", livemode: false, data: { object: { id: "pi_1", customer: "cus_1", receipt_email: RAW, status: "succeeded", amount: 1, amount_received: 1, currency: "usd", created: 1 } } };
  const sub = { id: "evt_s", type: "customer.subscription.updated", account: "acct_1", livemode: false, data: { object: { id: "sub_1", customer: "cus_1", status: "active", created: 1 } } };

  test("an invoice stores its customer_email trimmed and lower-cased", async () => {
    const st = await run([], inv);
    expect(st.find((x) => x.table === "stripe_invoices")!.row).toMatchObject({ email: NORM, customer_id: "cus_1" });
  });

  test("a payment intent stores its receipt_email trimmed and lower-cased", async () => {
    const st = await run([], pi);
    expect(st.find((x) => x.table === "stripe_payment_intents")!.row).toMatchObject({ email: NORM, customer_id: "cus_1" });
  });

  test("a subscription takes the email of the stored customer row, normalised", async () => {
    const st = await run([{ connected_account: "acct_1", customer_id: "cus_1", email: RAW }], sub);
    expect(st.find((x) => x.table === "stripe_subscriptions")!.row).toMatchObject({ email: NORM, customer_id: "cus_1" });
  });

  test("with no email anywhere the row keeps neither an email nor the cus_ id", async () => {
    const st = await run([{ connected_account: "acct_1", customer_id: "cus_1", email: "" }], sub);
    expect(st.find((x) => x.table === "stripe_subscriptions")!.row).toMatchObject({ email: null, customer_id: "" });
    const st2 = await run([], { ...pi, data: { object: { ...pi.data.object, receipt_email: null } } });
    expect(st2.find((x) => x.table === "stripe_payment_intents")!.row).toMatchObject({ email: null, customer_id: "" });
  });

  test("another account's customer row is not used", async () => {
    const st = await run([{ connected_account: "acct_2", customer_id: "cus_1", email: "x@y.z" }], sub);
    expect(st.find((x) => x.table === "stripe_subscriptions")!.row).toMatchObject({ email: null, customer_id: "" });
  });
});
