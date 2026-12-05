---
'@urql/core': patch
---

Normalize header names passed as an array to `fetchOptions.headers` to lowercase, like header names passed as an object or `Headers`. Previously, an array entry like `['Content-Type', 'application/json']` was sent alongside the default `content-type` and `accept` headers instead of replacing them, which resulted in combined values such as `application/json, application/json`.
