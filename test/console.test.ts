/**
 * Console UI tests — route registration + critical component render paths.
 *
 * Bun test environment: no DOM (typeof window === "undefined").
 * Tests cover:
 *   - Exported component identity + type
 *   - CONSOLE_ROUTES_MAP keys matching manifest.surfaces.console.routes
 *   - resolveRoute (route string from the host context) and the host's route parsing
 *   - SyncStateData / BackfillStatus type surface
 *
 * Follows the github exemplar v1.4.0 test/console.test.ts pattern.
 */

import { describe, expect, test } from "bun:test";
import {
  SyncStateDashboard,
  CONSOLE_ROUTES_MAP,
  resolveRoute,
} from "../src/console.tsx";
import type { SyncStateData, BackfillStatus } from "../src/console.tsx";
import { manifest } from "../manifest.ts";

// ---------------------------------------------------------------------------
// Route registration — route keys match manifest.surfaces.console.routes
// ---------------------------------------------------------------------------

describe("CONSOLE_ROUTES_MAP — route keys match manifest declaration", () => {
  test("the install route is not served by the iframe (the Console owns connect)", () => {
    expect("/extensions-admin/stripe/install" in CONSOLE_ROUTES_MAP).toBe(false);
  });

  test("sync state dashboard route is declared", () => {
    expect("/extensions-admin/stripe/accounts/:account_id/state" in CONSOLE_ROUTES_MAP).toBe(true);
  });

  test("route map has exactly 1 route", () => {
    expect(Object.keys(CONSOLE_ROUTES_MAP)).toHaveLength(1);
  });

  test("sync state route maps to SyncStateDashboard component", () => {
    expect(CONSOLE_ROUTES_MAP["/extensions-admin/stripe/accounts/:account_id/state"]).toBe(SyncStateDashboard);
  });

  test("every route key is declared by manifest.surfaces.console.routes (no drift)", () => {
    const manifestRoutes: readonly string[] = manifest.surfaces?.console?.routes ?? [];
    for (const key of Object.keys(CONSOLE_ROUTES_MAP)) {
      expect(manifestRoutes).toContain(key);
    }
  });
});

// ---------------------------------------------------------------------------
// Component identity
// ---------------------------------------------------------------------------

describe("Component exports", () => {
  test("SyncStateDashboard is a function component", () => {
    expect(typeof SyncStateDashboard).toBe("function");
  });
});

// ---------------------------------------------------------------------------
// Type surface assertions (compile-time + runtime light checks)
// ---------------------------------------------------------------------------

describe("Type surface", () => {
  test("SyncStateData type accepts canonical sync-state shape", () => {
    const sample: SyncStateData = {
      stripe_user_id: "acct_test",
      livemode: false,
      lag_events: 0,
      customer_count: 42,
      active_subscription_count: 10,
      open_invoice_count: 3,
      dispute_count: 0,
      refund_count_24h: 1,
      payout_state_pending: 2,
      per_event_type: [],
    };
    expect(sample.stripe_user_id).toBe("acct_test");
    expect(sample.per_event_type).toEqual([]);
  });

  test("BackfillStatus union covers all 5 lifecycle states", () => {
    const statuses: BackfillStatus[] = ["idle", "queued", "running", "completed", "failed"];
    expect(statuses).toHaveLength(5);
  });
});

// ---------------------------------------------------------------------------
// Iframe route choice + Console host bridge
// ---------------------------------------------------------------------------

import { _fmtEpoch } from "../src/console.tsx";
import { createHost, applyTheme, ApiError } from "../src/ui/host.ts";

describe("resolveRoute — view from the host's route string", () => {
  test("the state page carries its account id", () => {
    expect(resolveRoute("accounts/acct_1/state")).toEqual({ view: "state", params: { account_id: "acct_1" } });
    expect(resolveRoute("accounts/acct%2F2/state")).toEqual({ view: "state", params: { account_id: "acct/2" } });
  });
  test("leading and trailing slashes are ignored", () => {
    expect(resolveRoute("/accounts/acct_1/state/").params).toEqual({ account_id: "acct_1" });
    expect(resolveRoute("//accounts/acct_1/state//").params).toEqual({ account_id: "acct_1" });
  });
  test("absent, empty or unknown routes show the state dashboard without an account", () => {
    for (const r of [undefined, "", "/", "install", "accounts/acct_1", "accounts//state", "accounts/a/b/state", "accounts/%E0%A4%A/state"]) {
      expect(resolveRoute(r)).toEqual({ view: "state", params: {} });
    }
  });
});

test("_fmtEpoch shows a dash for a missing time", () => {
  expect(_fmtEpoch(undefined)).toBe("—");
});

type Listener = (e: { source: unknown; origin: string; data: unknown }) => void;
function fakeWindow() {
  const listeners: Listener[] = [];
  const sent: { msg: any; origin: string }[] = [];
  const parent = { postMessage: (msg: unknown, origin: string) => sent.push({ msg, origin }) };
  const win = {
    parent,
    document: { documentElement: { classList: { add() {}, remove() {} }, style: { setProperty() {} } } },
    addEventListener: (_: string, l: Listener) => listeners.push(l),
    removeEventListener: () => {},
  };
  const deliver = (origin: string, data: unknown, source: unknown = parent) => listeners.forEach((l) => l({ source, origin, data }));
  return { win: win as unknown as Window, sent, deliver };
}

describe("createHost — Console bridge", () => {
  test("acks the context, pins the Console origin and sends nothing to '*'", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    await host.whenReady();
    expect(sent[0]).toEqual({ msg: { type: "k9o:ext:ack" }, origin: "https://console.example" });
    host.toast("success", "Done.");
    expect(sent[1]?.origin).toBe("https://console.example");
    expect(sent.every((s) => s.origin !== "*")).toBe(true);
  });

  test("an api call resolves with the host's answer and rejects with its error", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const ok = host.api("GET", "/sync/status");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: { a: 1 } } });
    expect(await ok).toEqual({ status: 200, data: { a: 1 } });

    const bad = host.api("GET", "/sync/status?accountId=acct_1");
    const id2 = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id2, ok: false, status: 503, error: { code: "X", message: "down" } } });
    await expect(bad).rejects.toMatchObject({ code: "X", status: 503, message: "down" });
  });

  test("a reply from another origin or another window is ignored", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const p = host.api("GET", "/x");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    const reply = { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: {} } };
    deliver("https://evil.example", reply);
    deliver("https://console.example", reply, {});
    let settled = false;
    void p.then(() => (settled = true), () => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    host.dispose();
    await expect(p).rejects.toBeInstanceOf(ApiError);
  });

  test("refuses to call before the Console has answered", async () => {
    const { win } = fakeWindow();
    await expect(createHost(win).api("GET", "/x")).rejects.toMatchObject({ code: "API_NO_HOST" });
  });
});

test("applyTheme writes only custom properties", () => {
  const set: Record<string, string> = {};
  const cls = new Set<string>();
  const root = { style: { setProperty: (k: string, v: string) => (set[k] = v) }, classList: { add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c) } } as unknown as HTMLElement;
  applyTheme(root, { tokens: { "--color-text-primary": "#fff", color: "red" }, theme: "dark" });
  expect(set).toEqual({ "--color-text-primary": "#fff" });
  expect(cls.has("dark")).toBe(true);
});

describe("createHost — route from the context", () => {
  const ctx = (route?: unknown) => ({ type: "k9o:host:context", payload: route === undefined ? {} : { route } });

  test("a context without a route gives an empty route", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    expect(host.route()).toBe("");
    deliver("https://console.example", ctx());
    expect((await host.whenReady()).route).toBe("");
    expect(host.route()).toBe("");
  });

  test("reads the route and notifies when a later context changes it", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    const seen: string[] = [];
    host.onRoute((r) => seen.push(r));
    deliver("https://console.example", ctx("accounts/acct_1/state"));
    await host.whenReady();
    expect(host.route()).toBe("accounts/acct_1/state");
    deliver("https://console.example", ctx("accounts/acct_1/state"));
    deliver("https://console.example", ctx("accounts/acct_2/state"));
    deliver("https://console.example", ctx());
    expect(seen).toEqual(["accounts/acct_1/state", "accounts/acct_2/state", ""]);
  });

  test("a non-string route is ignored and unsubscribe stops notifications", () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    const seen: string[] = [];
    const off = host.onRoute((r) => seen.push(r));
    deliver("https://console.example", ctx(42));
    expect(host.route()).toBe("");
    off();
    deliver("https://console.example", ctx("accounts/a/state"));
    expect(seen).toEqual([]);
  });

  test("a context from another window does not change the route", () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", ctx("accounts/a/state"), {});
    expect(host.route()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Empty account id: no API call, empty state
// ---------------------------------------------------------------------------

import { _needsSelection } from "../src/console.tsx";
import { createElement } from "react";
// @ts-expect-error react-dom/server ships no types here (only used by this test)
import { renderToStaticMarkup } from "react-dom/server";

describe("SyncStateDashboard without an account id", () => {
  test("_needsSelection is true for undefined, empty and blank ids, false for a real id", () => {
    expect(_needsSelection(undefined)).toBe(true);
    expect(_needsSelection("")).toBe(true);
    expect(_needsSelection("  ")).toBe(true);
    expect(_needsSelection("acct_1")).toBe(false);
  });

  test("an empty id renders the empty state and issues no api() call", () => {
    const calls: unknown[][] = [];
    const host = { api: async (...a: unknown[]) => { calls.push(a); return { data: {} }; }, toast: () => {} };
    const html = renderToStaticMarkup(createElement(SyncStateDashboard as never, { host, params: {} } as never));
    expect(html).toContain("No account selected");
    expect(html).toContain("Open one from the Console to see its sync state.");
    expect(html).not.toContain("Run backfill");
    expect(html).not.toContain("Rotate token");
    expect(calls).toHaveLength(0);
  });

  test("with an id the dashboard renders its header (load path as before)", () => {
    const host = { api: async () => ({ data: {} }), toast: () => {} };
    const html = renderToStaticMarkup(createElement(SyncStateDashboard as never, { host, params: { account_id: "acct_1" } } as never));
    expect(html).not.toContain("No account selected");
    expect(html).toContain("acct_1");
  });
});
