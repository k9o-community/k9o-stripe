/**
 * k9o-stripe: the audit event for an outbound call, content-free and best effort.
 *
 * One event after each call attempt: the route name and the status class (`2xx`, `4xx`, `5xx`, or `unsent` when core wrote no
 * request). Never an id, an amount, an email, a key, or any Stripe answer. A failed or refused emit never fails the call.
 */
import type { ExtensionClient } from "@k9o/extension-runtime";
import type { AuditEvent } from "./routes.ts";

type AuditNamespace = ExtensionClient["audit"];

export const OUTBOUND_CALL_EVENT = "extension.stripe.outbound_call";

/** The closed payload: exactly these keys, nothing else is copied from the event. */
export function outboundCallPayload(e: AuditEvent): Record<string, unknown> {
  return { route: e.route, status_class: e.status_class };
}

export function emitOutboundCall(audit: AuditNamespace, e: AuditEvent): Promise<void> {
  return audit.emit(OUTBOUND_CALL_EVENT, outboundCallPayload(e));
}
