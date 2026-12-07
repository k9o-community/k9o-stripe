/**
 * k9o-stripe: BFF handler for the Console iframe, `GET /sync/status`.
 *
 * It calls Stripe nowhere. It reads this extension's own tables through the project tables client, and builds the
 * response field by field from an allowlist: no column of `stripe_sync_state` other than the account id is read, so
 * no other column ever leaves here. Query strings and bodies are never logged.
 *
 */
import type { BffHandler, BffNamespace } from "@k9o/extension-runtime";
import { createExtensionClient } from "@k9o/extension-runtime";
import { DIRECT_ACCOUNT } from "./webhook.ts";

export const SYNC_STATUS_PATH = "/sync/status";

/** Rows read per page and pages read per count. Counts are exact up to PAGE_SIZE * MAX_PAGES rows per table. */
const PAGE_SIZE = 1000;
const MAX_PAGES = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The slice of `k9o.tables` this handler reads (structural; the real client also returns a page cursor). */
export type BffTables = {
  query(
    tableName: string,
    filter?: Record<string, unknown>,
    opts?: {
      select?: string[];
      order?: Array<{ field: string; dir: "asc" | "desc" }>;
      limit?: number;
      cursor?: string;
    },
  ): Promise<{ rows: Array<Record<string, unknown>>; cursor?: string | null }>;
};

export type PerEventTypeView = { event_type: string; events_consumed: number; last_event_at?: number };

export type SyncStatusView = {
  stripe_user_id: string;
  livemode: boolean;
  last_sync_started_at?: number;
  last_sync_completed_at?: number;
  lag_events: number;
  customer_count: number;
  active_subscription_count: number;
  open_invoice_count: number;
  dispute_count: number;
  refund_count_24h: number;
  payout_state_pending: number;
  per_event_type: PerEventTypeView[];
};

function reply(status: number, code: string, message: string) {
  return { status, body: { code, message } };
}

function firstQuery(v: string | string[] | undefined): string {
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" ? s.trim() : "";
}

/** Reads rows matching `filter` page by page, keeping only the selected columns, up to the page cap. */
async function scan(
  tables: BffTables,
  table: string,
  filter: Record<string, unknown>,
  select: string[],
  order?: Array<{ field: string; dir: "asc" | "desc" }>,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await tables.query(table, filter, {
      select,
      limit: PAGE_SIZE,
      ...(order !== undefined ? { order } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    });
    // A gateway that ignores the filter must not count another account's rows.
    for (const r of res.rows) if (r["connected_account"] === filter["connected_account"]) out.push(r);
    if (res.cursor === undefined || res.cursor === null || res.cursor === "" || res.rows.length === 0) break;
    cursor = res.cursor;
  }
  return out;
}

function toMs(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

/** Builds the view the Console page reads (`SyncStateData`), from the account's own rows only. */
export async function buildSyncStatus(tables: BffTables, accountId: string, nowMs: number): Promise<SyncStatusView | null> {
  const { rows } = await tables.query("stripe_sync_state", { connected_account: accountId }, { select: ["connected_account"], limit: 2 });
  if (!rows.some((r) => r["connected_account"] === accountId)) return null;

  const scope = { connected_account: accountId };
  const [customers, subscriptions, invoices, events] = await Promise.all([
    scan(tables, "stripe_customers", scope, ["connected_account", "customer_id"]),
    scan(tables, "stripe_subscriptions", { ...scope, status: "active" }, ["connected_account", "status"]),
    scan(tables, "stripe_invoices", { ...scope, status: "open" }, ["connected_account", "status"]),
    scan(tables, "stripe_events", scope, ["connected_account", "event_type", "livemode", "received_at"], [{ field: "received_at", dir: "desc" }]),
  ]);

  const byType = new Map<string, { n: number; last?: number }>();
  let refunds24h = 0;
  let disputes = 0;
  for (const e of events) {
    const type = typeof e["event_type"] === "string" ? e["event_type"] : "";
    if (type === "") continue;
    const at = toMs(e["received_at"]);
    const cur = byType.get(type) ?? { n: 0 };
    cur.n += 1;
    if (at !== undefined && (cur.last === undefined || at > cur.last)) cur.last = at;
    byType.set(type, cur);
    if (type === "charge.refunded" && at !== undefined && nowMs - at <= DAY_MS) refunds24h += 1;
    if (type.startsWith("charge.dispute")) disputes += 1;
  }

  const perEventTypeRows: PerEventTypeView[] = [...byType.entries()]
    .sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))
    .map(([type, v]) => ({
      event_type: type,
      events_consumed: v.n,
      ...(v.last !== undefined ? { last_event_at: Math.floor(v.last / 1000) } : {}),
    }));

  return {
    stripe_user_id: accountId,
    // The newest ledger row decides; an account with no events yet reads as test mode.
    livemode: events[0]?.["livemode"] === true,
    lag_events: 0,
    customer_count: customers.length,
    active_subscription_count: subscriptions.length,
    open_invoice_count: invoices.length,
    dispute_count: disputes,
    refund_count_24h: refunds24h,
    payout_state_pending: 0,
    per_event_type: perEventTypeRows,
  };
}

export type BffDeps = {
  /** Builds the tables client for one dispatch from its `ctx.client`. */
  tablesFor: (ctx: Parameters<BffHandler>[1]) => BffTables;
  now?: () => number;
};

export function makeBffHandlers(deps: BffDeps): { status: BffHandler } {
  const status: BffHandler = async (req, ctx) => {
    // No accountId means the platform's own account: its rows are keyed on the constant `direct`.
    const accountId = firstQuery(req.query["accountId"]) || DIRECT_ACCOUNT;
    const view = await buildSyncStatus(deps.tablesFor(ctx), accountId, (deps.now ?? Date.now)());
    if (view === null) return reply(404, "not_found", "No Stripe account with that id is connected.");
    return { status: 200, body: view };
  };
  return { status };
}

/** Registers the Console BFF handlers. The paths are exactly the manifest's declared external endpoints. */
export function registerBff(bff: BffNamespace, extensionSlug: string): void {
  const { status } = makeBffHandlers({
    tablesFor: (ctx) =>
      createExtensionClient({
        context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? extensionSlug },
      }).tables as unknown as BffTables,
  });
  bff.handle(SYNC_STATUS_PATH, status);
}

