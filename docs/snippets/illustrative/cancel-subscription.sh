# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X POST "<gateway-url>/@<project-slug>/extensions/stripe/api/subscriptions/<subscription-id>/cancel" \
  -H "Authorization: Bearer <operator-token>"
