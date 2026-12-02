---
'@urql/core': patch
---

Honor `fetchOptions.signal` in `fetchExchange` while still aborting requests when urql tears them down.
