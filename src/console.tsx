/**
 * stripe: Console UI, served as an iframe from the extension's static bundle (`iframe/console/index.html`).
 *
 * One view, chosen from the `route` the Console sends in its host context (the tail after /extensions/<slug>/):
 *   accounts/:account_id/state       -> SyncStateDashboard (Architect + Scout)
 * Connecting, reconnecting and disconnecting Stripe (the OAuth flow) belong to the Console, not to this page.
 *
 * The look is the Console's (src/ui: tokens, Button, Pill, Panel, Stat, EmptyState). Calls to this extension's API go
 * through the Console (`host.api`), which makes them as the operator; the iframe holds no token. Outcomes of an
 * action are Console toasts; what stays true on the page is shown in the page.
 */

import { useCallback, useEffect, useState, type FC, type ReactNode } from "react";
import { ApiError, type Host } from "./ui/host.ts";
import { Button, EmptyState, Loading, Notice, PageHeader, Panel, Pill, Stat, type PillVariant } from "./ui/kit.tsx";

export type ConsoleRouteProps = {
  host: Host;
  params: Record<string, string>;
};

type ConsoleRouteMap = Record<string, FC<ConsoleRouteProps>>;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// Sync state
// ---------------------------------------------------------------------------

type BackfillStatus = "idle" | "queued" | "running" | "completed" | "failed";

type PerEventTypeState = { event_type: string; events_consumed: number; last_event_at?: number };

type SyncStateData = {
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
  per_event_type: PerEventTypeState[];
  backfill_status?: BackfillStatus;
};

type SyncDashboardState =
  | { status: "loading" }
  | { status: "loaded"; data: SyncStateData }
  | { status: "error"; message: string };

const BACKFILL_PILL: Record<BackfillStatus, { variant: PillVariant; label: string }> = {
  idle: { variant: "default", label: "Backfill idle" },
  queued: { variant: "info", label: "Backfill queued" },
  running: { variant: "primary", label: "Backfill running" },
  completed: { variant: "success", label: "Backfill completed" },
  failed: { variant: "danger", label: "Backfill failed" },
};

export function _fmtEpoch(ts?: number): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString();
}

/** True when no account id is selected: the dashboard must make no API call and show the empty state. */
export function _needsSelection(id: string | undefined): boolean {
  return !id || id.trim() === "";
}

const num = (n: number): string => n.toLocaleString();

const SyncStateDashboard: FC<ConsoleRouteProps> = ({ host, params }) => {
  const accountId = params["account_id"] ?? "";
  const [dash, setDash] = useState<SyncDashboardState>({ status: "loading" });

  const load = useCallback(async () => {
    if (_needsSelection(accountId)) return;
    setDash({ status: "loading" });
    try {
      const r = await host.api<SyncStateData>("GET", `/sync/status?accountId=${encodeURIComponent(accountId)}`);
      setDash({ status: "loaded", data: r.data });
    } catch (e) {
      if (e instanceof ApiError && e.status === 503) {
        const retry = (e.context as { retryAfter?: string } | undefined)?.retryAfter;
        setDash({ status: "error", message: `Stripe is rate-limiting requests. ${retry ? `Try again after ${retry}.` : "Try again shortly."}` });
      } else {
        setDash({ status: "error", message: errorText(e) });
      }
    }
  }, [host, accountId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Refresh every 30 s while a backfill is queued or running.
  useEffect(() => {
    const id = setInterval(() => {
      if (dash.status === "loaded" && (dash.data.backfill_status === "running" || dash.data.backfill_status === "queued")) void load();
    }, 30_000);
    return () => clearInterval(id);
  }, [dash, load]);

  const d = dash.status === "loaded" ? dash.data : null;
  const backfill = BACKFILL_PILL[d?.backfill_status ?? "idle"];
  const tile = (label: string, v: number): ReactNode => <Stat key={label} label={label} value={num(v)} />;

  if (_needsSelection(accountId)) {
    return (
      <main className="k9o-page">
        <PageHeader title="Sync state" />
        <EmptyState title="No account selected" description="Open one from the Console to see its sync state." />
      </main>
    );
  }

  return (
    <main className="k9o-page">
      <PageHeader
        title="Sync state"
        sub={<>Account <code>{accountId}</code></>}
        actions={<Button variant="secondary" loading={dash.status === "loading"} onClick={load}>Refresh</Button>}
      />

      {dash.status === "error" && (
        <Notice variant="danger" title="Couldn't load the sync state">{dash.message}</Notice>
      )}
      {dash.status === "loading" && <Loading>Loading sync state…</Loading>}

      {d && (
        <>
          <div className="k9o-row">
            <Pill variant={d.livemode ? "primary" : "default"}>{d.livemode ? "Live mode" : "Test mode"}</Pill>
            {d.lag_events > 0 && <Pill variant={d.lag_events > 100 ? "danger" : "warning"}>{num(d.lag_events)} events behind</Pill>}
            <Pill variant={backfill.variant}>{backfill.label}</Pill>
          </div>

          <div className="k9o-stats">
            {tile("Customers", d.customer_count)}
            {tile("Active subscriptions", d.active_subscription_count)}
            {tile("Open invoices", d.open_invoice_count)}
            {tile("Refunds, 24 h", d.refund_count_24h)}
            {tile("Disputes", d.dispute_count)}
            {tile("Payouts pending", d.payout_state_pending)}
          </div>

          <div className="k9o-stats">
            <Stat text label="Stripe account" value={<code>{d.stripe_user_id}</code>} />
            <Stat text label="Last sync started" value={_fmtEpoch(d.last_sync_started_at)} />
            <Stat text label="Last sync completed" value={_fmtEpoch(d.last_sync_completed_at)} />
          </div>

          <Panel title="Events by type" description="Events received from Stripe since the connection was made." flush>
            {d.per_event_type.length === 0 ? (
              <EmptyState title="No events yet" description="Events appear here after the first sync cycle." />
            ) : (
              <table className="k9o-table">
                <thead>
                  <tr>
                    <th scope="col">Event type</th>
                    <th scope="col" className="k9o-num">Events</th>
                    <th scope="col">Last event</th>
                  </tr>
                </thead>
                <tbody>
                  {d.per_event_type.map((r) => (
                    <tr key={r.event_type}>
                      <td className="k9o-primary"><code>{r.event_type}</code></td>
                      <td className="k9o-num">{num(r.events_consumed)}</td>
                      <td className="k9o-meta">{_fmtEpoch(r.last_event_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>
        </>
      )}
    </main>
  );
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export const CONSOLE_ROUTES_MAP: ConsoleRouteMap = {
  "/extensions-admin/stripe/accounts/:account_id/state": SyncStateDashboard,
};

export type ResolvedRoute = { view: "state"; params: Record<string, string> };

const STATE_ROUTE = /^accounts\/([^/]+)\/state$/;

/**
 * Picks the view from the host's route string (leading and trailing slashes ignored). The only page this iframe serves
 * is the sync state; an empty or unknown route shows it too (with no account id), because the Console owns the install flow.
 */
export function resolveRoute(route: string | undefined): ResolvedRoute {
  const clean = (route ?? "").replace(/^\/+|\/+$/g, "");
  const m = STATE_ROUTE.exec(clean);
  if (m) {
    try {
      return { view: "state", params: { account_id: decodeURIComponent(m[1] ?? "") } };
    } catch {
      /* malformed escape: fall through to the default */
    }
  }
  return { view: "state", params: {} };
}

export { SyncStateDashboard };
export type { SyncStateData, PerEventTypeState, BackfillStatus };
