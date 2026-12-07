/**
 * k9o-stripe: the form encoder for a Stripe request body (`application/x-www-form-urlencoded`).
 *
 * A route's plan builds an ordered list of `[name, value]` pairs from ITS allowlisted fields only. Names are source
 * constants, or `metadata[<key>]` where `<key>` matches METADATA_KEY_RE: no `[`, `]`, `&`, `=`, `%`, `+`, whitespace or
 * control character can occur in a name, so a caller's key cannot open a nested parameter or start a second field. Values are
 * strings, percent-encoded by URLSearchParams (which encodes `& = + [ ]`, `%` and line breaks). A name is never added twice.
 * A caller's object is never spread; `metadata` is the one object read, entry by entry.
 */

export type Pair = readonly [name: string, value: string];

/** A metadata key: Stripe allows up to 40 characters and no square brackets; this is narrower. No `..`, no leading dot. */
export const METADATA_KEY_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,39}$/;
/** A name written in source: lower-case words, one optional nested word in brackets. */
const CONSTANT_NAME_RE = /^[a-z_]{1,40}(\[[a-z_]{1,40}\])?$/;
const METADATA_NAME_RE = /^metadata\[[A-Za-z0-9_-][A-Za-z0-9_.-]{0,39}\]$/;

export const METADATA_LIMITS = { keys: 10, value: 500, total: 4096 } as const;

export function isMetadataKey(k: string): boolean {
  return METADATA_KEY_RE.test(k) && !k.includes("..");
}

/** The encoded body, or a thrown Error (a programming error: the plan built a bad name or a repeat). */
export function encodeForm(pairs: readonly Pair[]): string {
  const seen = new Set<string>();
  for (const [name, value] of pairs) {
    if (!(CONSTANT_NAME_RE.test(name) || (METADATA_NAME_RE.test(name) && !name.includes("..")))) throw new Error("form: a parameter name is not allowed");
    if (seen.has(name)) throw new Error("form: a parameter name is repeated");
    seen.add(name);
    if (typeof value !== "string") throw new Error("form: a value is not a string");
  }
  return new URLSearchParams(pairs.map(([n, v]) => [n, v] as [string, string])).toString();
}

/** An integer as the string Stripe reads: only a safe integer is written. */
export function intValue(n: number): string {
  if (!Number.isSafeInteger(n)) throw new Error("form: not a safe integer");
  return String(n);
}
