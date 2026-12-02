---
'@urql/core': patch
---

Stop re-emitting a query's last result with `stale: true` when a `teardown` for it is dispatched with `client.reexecuteOperation` while it's still subscribed.
