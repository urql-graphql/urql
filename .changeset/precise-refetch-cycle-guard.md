---
'@urql/exchange-graphcache': patch
---

Fix Graphcache blocking the refetch of a dependent query that misses the cache after another query's result, when the refetch wouldn't cause a refetch cycle. Such a query was left on its last result, marked as `stale`, instead of being refetched. Graphcache now tracks which query results led to a dependent query's reexecute, and only blocks its refetch when the query's own result is among them.
