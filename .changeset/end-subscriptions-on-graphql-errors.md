---
'@urql/core': patch
---

End subscriptions in `subscriptionExchange` when the transport's `error` callback receives `GraphQLError[]` (as `graphql-ws` does). Previously the error result kept `hasNext: true`, so the subscription stayed active and executing it again was deduplicated instead of starting a new subscription.
