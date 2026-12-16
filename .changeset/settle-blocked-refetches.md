---
'@urql/exchange-graphcache': patch
---

Fix executions of a query never resolving after Graphcache blocked its refetch twice to prevent refetch cycles. Graphcache now delivers the query's last result again when it blocks its refetch, which stays `stale`, since its data may be outdated, but stops the `Client` from deduplicating further executions of the query.
