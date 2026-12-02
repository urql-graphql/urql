---
'@urql/solid': major
---

Support Solid 2 (`solid-js@^2`), dropping support for Solid 1. `Provider` is now the client context itself (`<Provider value={client}>` is unchanged), and with `suspense` enabled, `createQuery` suspends inside a `<Loading>` boundary instead of `<Suspense>`. The `@solid-primitives/utils` dependency was removed.
