# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X POST "<gateway-url>/@<project-slug>/extensions/stripe/api/customers" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "email": "<customer-email>",
    "name": "<customer-name>",
    "metadata": { "plan": "pro" },
    "idempotency_key": "<idempotency-key>"
  }'
