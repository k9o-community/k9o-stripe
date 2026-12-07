# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X GET "<gateway-url>/@<project-slug>/extensions/stripe/api/sync/status?accountId=<stripe-account-id>" \
  -H "Authorization: Bearer <operator-token>"
