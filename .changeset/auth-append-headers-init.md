---
'@urql/exchange-auth': patch
---

Keep existing `fetchOptions.headers` passed as a `Headers` instance or an array when calling `appendHeaders`. Previously, these were spread like a plain object, which dropped a `Headers` instance's entries and turned array entries into numeric keys.
