/**
 * k9o-stripe: the install's settings, read per call from the install's own config route
 * (`GET /@<project>/extensions/<slug>/config`) with the dispatch's plugin token.
 *
 * This is the platform's own route and the platform's own per-dispatch token. It is not a Stripe credential, and it is
 * the reason this file is outside src/: the sweep over src/ (test/no-token-sweep.test.ts) pins that nothing there carries
 * a credential header at all. Fails closed: any non-200, malformed or missing value, timeout or `needsReview` is
 * `undefined` (see parseSettings), and the caller refuses.
 */
import { parseSettings, type InstallSettings, type SettingsReader } from "../src/settings.ts";

export type ConfigClient = { baseUrl: string; projectSlug: string; extensionSlug: string; pluginToken: string };
export type FetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; redirect: "error"; signal: AbortSignal },
) => Promise<{ status: number; json(): Promise<unknown> }>;

const READ_TIMEOUT_MS = 5000;

export function configSettingsReader(client: ConfigClient, fetchFn: FetchFn = globalThis.fetch as unknown as FetchFn): SettingsReader {
  return {
    async read(): Promise<InstallSettings | undefined> {
      try {
        const url = `${client.baseUrl}/@${encodeURIComponent(client.projectSlug)}/extensions/${encodeURIComponent(client.extensionSlug)}/config`;
        const res = await fetchFn(url, {
          method: "GET",
          headers: { Authorization: `Bearer ${client.pluginToken}`, accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        });
        if (res.status !== 200) return undefined;
        const data = ((await res.json()) as { data?: { values?: Record<string, unknown>; needsReview?: unknown } }).data;
        if (data === undefined || data === null || typeof data.values !== "object" || data.values === null || data.needsReview === true) return undefined;
        return parseSettings(data.values);
      } catch {
        return undefined;
      }
    },
  };
}
