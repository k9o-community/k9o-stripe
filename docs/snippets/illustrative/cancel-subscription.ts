import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const stripe = k9o.extensions.get("stripe");

try {
  // Cancel a subscription at once. The call takes no idempotency key. Cancelling cannot be undone here.
  const subscription = await stripe.subscriptions.cancel({ subscriptionId: "<subscription-id>" });
  console.log(`${subscription.id} is ${subscription.status}, cancelled at ${subscription.canceled_at}`);
} catch (error) {
  // For example K9O_FEATURE_DISABLED while Payment calls is off.
  console.log(`Stripe call refused: ${error instanceof Error ? error.message : error}`);
}
