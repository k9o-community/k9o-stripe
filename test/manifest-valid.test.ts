/**
 * The manifest against the signer's own validator. The validator lives in the framework repository; point
 * K9O_MANIFEST_VALIDATOR at its `validate.ts` (the module that exports `validateManifest`) to run this. Without it the test is skipped.
 */
import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";
import { EVENT_SETTING_TO_TYPE, EVENT_TYPES } from "../src/settings.ts";

const path = process.env["K9O_MANIFEST_VALIDATOR"];
const PROTECTED = ["payments_outbound_enabled", "payments_max_amount_minor_units", "outbound_api_rate_limit_per_minute", "enabled_event_types"] as const;

describe("manifest validates", () => {
  (path === undefined || path === "" ? test.skip : test)("validateManifest accepts the manifest, and the emitted install_config keeps every guarding setting protected", async () => {
    const v = (await import(path as string)) as { validateManifest: (m: unknown) => { ok: boolean; error?: unknown; value?: { requires?: unknown; install_config?: unknown } } };
    const r = v.validateManifest(manifest);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.value?.requires).toBeDefined();
    expect(r.value?.install_config).toBeDefined();
    const emitted = (r.value?.install_config ?? []) as Array<{ key: string; protected?: boolean; default?: unknown }>;
    for (const k of PROTECTED) expect([k, emitted.find((c) => c.key === k)?.protected]).toEqual([k, true]);
    expect(emitted.find((c) => c.key === "payments_outbound_enabled")?.default).toBe(false);
  });

  test("the four settings that guard a control are protected, so a change needs a fresh step-up", () => {
    for (const k of PROTECTED) expect([k, (manifest.install_config ?? []).find((c) => c.key === k)?.protected]).toEqual([k, true]);
    expect((manifest.install_config ?? []).map((c) => c.key).sort()).toEqual([...PROTECTED].sort());
  });

  test("the install settings avoid the words the validator reserves for destinations and credentials", () => {
    const re = /\b(urls?|uris?|hosts?|hostnames?|domains?|endpoints?|origins?|secrets?|tokens?|passwords?|credentials?|bearer)\b/i;
    for (const c of manifest.install_config ?? []) expect([c.key, re.test(`${c.key} ${c.label} ${c.description}`.replace(/_/g, " "))]).toEqual([c.key, false]);
  });

  test("the declared defaults are the spec's", () => {
    const by = Object.fromEntries((manifest.install_config ?? []).map((c) => [c.key, c]));
    expect(by["payments_outbound_enabled"]?.default).toBe(false);
    expect(by["payments_max_amount_minor_units"]).toMatchObject({ default: 100000, min: 1, max: 99999999 });
    expect(by["outbound_api_rate_limit_per_minute"]).toMatchObject({ default: 60, sentinels: [-1] });
    expect((by["enabled_event_types"]?.default as string[]).length).toBe(14);
    expect(by["enabled_event_types"]?.default).toEqual((by["enabled_event_types"] as unknown as { values: string[] }).values);
    expect((by["enabled_event_types"]?.default as string[]).map((v) => EVENT_SETTING_TO_TYPE[v as keyof typeof EVENT_SETTING_TO_TYPE])).toEqual([...EVENT_TYPES]);
  });

  test("the role is a bearer on api.stripe.com and the grant names it", () => {
    expect(manifest.requires).toEqual([{ role: "stripe-api", shape: "bearer", issuer: "stripe", destination_hosts: ["api.stripe.com"] }]);
  });

  test("the retired flags, Connect-only and held settings are not declared", () => {
    const keys = JSON.stringify(manifest.install_config ?? []) + JSON.stringify((manifest as { feature_flags?: unknown }).feature_flags ?? []);
    for (const k of ["feature_flags", "transparency_anchor_emit_enabled", "custody_mode_mandatory", "audit_per_event_materialisation_enabled", "max_stripe_accounts_per_project", "backfill_max_days_lookback"]) expect(keys).not.toContain(k);
    expect(JSON.stringify(manifest)).not.toContain("mc_");
    expect("feature_flags" in manifest).toBe(false);
  });

  test("the listing says a restricted key (rk_), never a secret key, that payments are not reviewed, that nothing is charged, and fits 2048 characters", () => {
    const d = manifest.listing?.description ?? "";
    expect(d.length).toBeLessThanOrEqual(2048);
    expect(d).toContain("`rk_`");
    expect(d).toContain("never a secret key (`sk_`)");
    expect(d).toContain("not reviewed by the platform's review gate");
    expect(d).toContain("never confirms it and never charges anyone");
    expect(d).not.toMatch(/makes no call to Stripe/i);
    expect(/audited/i.test(d)).toBe(false);
  });
});
