import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const stripe = k9o.extensions.get("stripe");

try {
  // Create an unconfirmed payment intent. Creating it charges no one: the customer's own client confirms it.
  // The amount is in minor units (2000 is 20.00 in a two-decimal currency).
  const intent = await stripe.paymentIntents.create({
    body: {
      amount: 2000,
      currency: "usd",
      idempotency_key: "<idempotency-key>",
    },
  });
  console.log(`Created ${intent.id}: ${intent.status}, ${intent.amount} ${intent.currency}`);
} catch (error) {
  // For example K9O_FEATURE_DISABLED while Payment calls is off, or K9O_VALIDATION_ERROR for an amount over the cap.
  console.log(`Stripe call refused: ${error instanceof Error ? error.message : error}`);
}
