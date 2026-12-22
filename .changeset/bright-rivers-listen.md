---
'urql': patch
---

Fix `useSubscription`'s `fetching` state to remain `true` while its source is active and become `false` when the source completes, as documented. Previously, it was `false` once the first result arrived, and `true` once the subscription completed. If you use `fetching` to show a loading state until the first result, check for `data` and `error` instead. Local React effect cleanup and stale sources no longer report a completed active subscription, and restarting a subscription with `executeSubscription` sets `fetching` to `true` again
