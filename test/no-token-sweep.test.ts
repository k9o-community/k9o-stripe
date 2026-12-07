/**
 * The extension holds no credential and no Connect install: nothing under src/ or function/ may call the platform's key service
 * (`kibo.`), carry a token cipher, or carry an `Authorization` header, except the one on the platform's own config read in
 * function/config-reader.ts. The platform adds the Stripe credential to each request (`credentials.send`).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";

function sources(dir: URL): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const u = new URL(e.name + (e.isDirectory() ? "/" : ""), dir);
    if (e.isDirectory()) out.push(...sources(u));
    else if (/\.(tsx?|json)$/.test(e.name)) out.push(u.pathname);
  }
  return out;
}

const srcFiles = sources(new URL("../src/", import.meta.url));
const fnFiles = sources(new URL("../function/", import.meta.url));
const FORBIDDEN = ["kibo.", "TokenCipher", "getToken", "accessCt", "refreshCt", "exchangeCode", "refreshTokens", "decrypt(", "client_secret", "connect.stripe.com", "sk_", "installStart", "installComplete"];

describe("no token code in src/ or function/", () => {
  test("the sweep reads files", () => {
    expect(srcFiles.length).toBeGreaterThan(5);
    expect(fnFiles.length).toBeGreaterThan(1);
  });

  test("no file in src/ or function/ contains a forbidden word", () => {
    for (const f of [...srcFiles, ...fnFiles]) {
      const text = readFileSync(f, "utf8");
      for (const w of FORBIDDEN) expect([f, w, text.toLowerCase().includes(w.toLowerCase())]).toEqual([f, w, false]);
    }
  });

  test("src/ carries no Authorization header at all", () => {
    for (const f of srcFiles) expect([f, /authorization/i.test(readFileSync(f, "utf8"))]).toEqual([f, false]);
  });

  test("function/ carries exactly one Authorization header: the config read's, to the platform's config url", () => {
    for (const f of fnFiles) {
      const n = (readFileSync(f, "utf8").match(/authorization\s*:/gi) ?? []).length;
      expect([f, n]).toEqual([f, f.endsWith("/function/config-reader.ts") ? 1 : 0]);
    }
    const reader = readFileSync(new URL("../function/config-reader.ts", import.meta.url), "utf8");
    expect(reader).toContain("/extensions/${encodeURIComponent(client.extensionSlug)}/config`");
    expect((reader.match(/fetchFn\(/g) ?? []).length).toBe(1);
  });

  test("the retired Connect modules are gone", () => {
    for (const n of ["main.ts", "oauth.ts"]) expect(existsSync(new URL(`../src/${n}`, import.meta.url))).toBe(false);
  });

  test("the sweep catches what it names", () => {
    expect(/kibo\./i.test("await k9o.kibo.decrypt(x)")).toBe(true);
    expect(/authorization/i.test("{ Authorization: `Bearer ${t}` }")).toBe(true);
    expect("https://connect.stripe.com/oauth".includes("connect.stripe.com")).toBe(true);
  });
});
