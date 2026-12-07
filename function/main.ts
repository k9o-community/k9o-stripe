/**
 * Packaged sandbox function for k9o-stripe (R18 signed function image).
 *
 * Serves three things:
 *   - the declared `webhook_ingress` path `/stripe` (`context.kind === "webhook"`). The gateway verifies `Stripe-Signature`
 *     before it enqueues the frame; this function holds no signing secret and verifies nothing. The install's
 *     `enabled_event_types` setting is read per delivery: a type that is not listed is acknowledged and dropped with a count,
 *     and a setting that cannot be read throws, so the gateway retries and nothing is written. Any normal return acknowledges.
 *   - the Console BFF route `GET /sync/status` (src/bff.ts), which reads only the extension's own tables;
 *   - the outbound routes of src/routes.ts, each one Stripe call through `k9o.credentials.send` on the `stripe-api` role. Core
 *     adds the credential; this function holds none.
 *
 * The registry client below is built from an inert boot context and does no I/O; the plugin token is minted per dispatch and
 * arrives on the frame, so each handler call builds its own client from `ctx.client`.
 */
import { createExtensionClient, startInvokeServer } from "@k9o/extension-runtime";
import { registerBff } from "../src/bff.ts";
import { ingestWithSettings } from "../src/ingest.ts";
import { ROUTES, registerRoutes } from "../src/routes.ts";
import { defaultSettingsFor, makeDepsFor } from "./wiring.ts";

const EXTENSION_SLUG = "stripe";

const registry = createExtensionClient({
  context: { pluginToken: "boot-inert", baseUrl: "http://127.0.0.1:0", projectId: "boot", projectSlug: "boot" },
});

registerBff(registry.bff, EXTENSION_SLUG);

registry.webhookIngress.handle("/stripe", async (delivery, ctx) => {
  const k9o = createExtensionClient({
    context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG },
  });
  const settings = defaultSettingsFor(EXTENSION_SLUG)(ctx as never);
  return ingestWithSettings(
    { deliveryId: delivery.deliveryId, body: delivery.body, json: delivery.json },
    k9o.tables,
    async () => (await settings.read().catch(() => undefined))?.enabledEventTypes,
  );
});

// The outbound routes. Each handler builds its own client from `ctx.client`.
registerRoutes(
  registry.bff,
  ROUTES,
  makeDepsFor((ctx) => createExtensionClient({ context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG } })),
);

startInvokeServer(registry.functions, {
  bff: registry.bff,
  hooks: registry.hooks,
  webhookIngress: registry.webhookIngress,
});
