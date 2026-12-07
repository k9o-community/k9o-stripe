import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

// Read the newest customer rows of one account from the table the extension fills.
const customers = await k9o.query<{ customer_id: string; email: string; delinquent: boolean }>(
  "SELECT customer_id, email, delinquent FROM stripe_customers WHERE connected_account = :account ORDER BY created_at_stripe DESC LIMIT 10",
  { account: "direct" },
);

for (const customer of customers.data) {
  console.log(`${customer.customer_id} ${customer.email}${customer.delinquent ? " (delinquent)" : ""}`);
}
