import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const stripe = k9o.extensions.get("stripe");

try {
  // Repeat the same idempotency_key to retry the same operation; use a new one for a new customer.
  const customer = await stripe.customers.create({
    body: {
      email: "<customer-email>",
      name: "<customer-name>",
      metadata: { plan: "pro" },
      idempotency_key: "<idempotency-key>",
    },
  });
  console.log(`Created ${customer.id} at ${customer.created_at}`);
} catch (error) {
  console.log(`Stripe call refused: ${error instanceof Error ? error.message : error}`);
}
