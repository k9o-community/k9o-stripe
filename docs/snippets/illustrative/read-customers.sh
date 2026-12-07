# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X POST "<gateway-url>/@<project-slug>/query" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "sql": "SELECT customer_id, email, delinquent FROM stripe_customers WHERE connected_account = $1 ORDER BY created_at_stripe DESC LIMIT 10",
    "params": ["direct"]
  }'
