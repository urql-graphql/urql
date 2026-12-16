---
'@urql/exchange-graphcache': patch
---

Fix queries never settling when executed again while active after a result without data, e.g. an error on the root field or a network error. Graphcache's refetch-cycle guard now only applies to reexecutes of dependent queries that it issued itself, and partial results are no longer marked as `stale` once their request has completed.
