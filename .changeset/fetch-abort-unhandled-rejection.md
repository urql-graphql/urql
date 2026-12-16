---
'@urql/core': patch
---

Fix an unhandled `AbortError` rejection when a source using the `fetchExchange` is torn down while a `multipart/mixed` (`@defer`) or `text/event-stream` response is still streaming. This happened when unsubscribing from a subscription, and with `toPromise()` once the last result arrives before the response has ended.
