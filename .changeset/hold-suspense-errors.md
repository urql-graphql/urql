---
'urql': patch
---

Fix several failing `useQuery` hooks refetching each other forever in a shared `Suspense` boundary, without leaving its fallback. If other queries of a `Client` are still loading, or a query keeps failing, its error is now held in the suspense cache for a short time, which doubles each time the query fails again. Resetting an error boundary executes the query again once the error isn't held anymore
