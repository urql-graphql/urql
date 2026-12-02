---
'@urql/core': patch
---

Unsubscribe from a `subscriptionExchange` transport when the operation ends on a value that the transport emits synchronously while it's being subscribed to. Previously, the transport's subscription stayed open.
