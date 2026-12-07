/**
 * Every operation in openapi.yaml declares a valid, unique `x-k9o-method` ("<group>.<verb>").
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const FORBIDDEN = new Set(["then", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "__proto__", "toJSON"]);
const NAME = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;

function readOperations(): { op: string; method: string | null }[] {
  const text = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
  const out: { op: string; method: string | null }[] = [];
  let inPaths = false;
  let cur: { op: string; method: string | null } | null = null;
  let path = "";
  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) inPaths = /^paths:\s*$/.test(line);
    if (!inPaths) continue;
    const p = /^ {2}(\/[^:]*):\s*$/.exec(line);
    if (p) path = p[1]!;
    const m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
    if (m) {
      cur = { op: `${m[1]!.toUpperCase()} ${path}`, method: null };
      out.push(cur);
      continue;
    }
    const x = /^ {6}x-k9o-method:\s*"?([^"\s]+)"?\s*$/.exec(line);
    if (x && cur) cur.method = x[1]!;
  }
  return out;
}

describe("x-k9o-method", () => {
  const ops = readOperations();

  test("the spec has operations", () => {
    expect(ops.length).toBeGreaterThan(0);
  });

  test("every operation declares x-k9o-method", () => {
    expect(ops.filter((o) => o.method === null).map((o) => o.op)).toEqual([]);
  });

  test("every name matches the grammar and avoids forbidden words", () => {
    for (const o of ops) {
      expect(o.method ?? "", o.op).toMatch(NAME);
      for (const part of (o.method ?? "").split(".")) expect(FORBIDDEN.has(part), `${o.op}: ${part}`).toBe(false);
    }
  });

  test("names are unique", () => {
    const names = ops.map((o) => o.method);
    expect(new Set(names).size).toBe(names.length);
  });
});
