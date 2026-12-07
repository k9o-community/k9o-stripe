import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const stripe = k9o.extensions.get("stripe");

try {
  // Create a customer. Repeat the same idempotency_key to retry the same operation; use a new one for a new customer.
  const customer = await stripe.customers.create({
    body: {
      email: "<customer-email>",
      name: "<customer-name>",
      idempotency_key: "<idempotency-key>",
    },
  });
  console.log(`Created ${customer.id} (livemode ${customer.livemode})`);

  // Read the sync state of one Stripe account from your project's tables. No Stripe call is made.
  const state = await stripe.sync.status({ query: { accountId: "<stripe-account-id>" } });
  console.log(`${state.customer_count} customers, ${state.active_subscription_count} active subscriptions`);
  for (const entry of state.per_event_type) {
    console.log(`${entry.event_type}: ${entry.events_consumed}`);
  }
} catch (error) {
  // A refused call, for example credential_not_bound, or not_found for an account with no events, rejects.
  console.log(`Stripe call refused: ${error instanceof Error ? error.message : error}`);
}
