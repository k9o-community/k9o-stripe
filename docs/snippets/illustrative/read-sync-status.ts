import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const stripe = k9o.extensions.get("stripe");

try {
  // Read the sync state of one Stripe account. Reads your project's tables only; makes no Stripe call.
  const state = await stripe.sync.status({ query: { accountId: "<stripe-account-id>" } });

  console.log(state.livemode, state.customer_count, state.active_subscription_count, state.open_invoice_count);
  for (const entry of state.per_event_type) {
    console.log(entry.event_type, entry.events_consumed, entry.last_event_at);
  }
} catch (error) {
  // A rejection, for example not_found when no event of that account has been received.
  console.log(`Stripe call refused: ${error instanceof Error ? error.message : error}`);
}
