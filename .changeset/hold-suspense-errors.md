---
'urql': patch
---

Fix several failing `useQuery` hooks in a shared `Suspense` boundary refetching forever without leaving the fallback. Errors are now kept in the suspense cache while other queries are still suspended, and React may retry the render, instead of being evicted as soon as they're read
