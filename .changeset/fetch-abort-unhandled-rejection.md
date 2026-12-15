---
'@urql/core': patch
---

Fix an unhandled `AbortError` rejection when a source using the `fetchExchange` is torn down while a `multipart/mixed` (`@defer`) response is still streaming, as `toPromise()` does once the last result arrives before the response's closing boundary.
