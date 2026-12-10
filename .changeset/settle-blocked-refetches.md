---
'@urql/exchange-graphcache': patch
---

Settle queries whose refetch Graphcache blocks to prevent refetch cycles, by delivering their last result again. Previously, they were left on `stale: true` indefinitely, and the `Client` would then deduplicate any further executions of the same query, which never resolved.
