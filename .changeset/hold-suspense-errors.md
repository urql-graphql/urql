---
'urql': patch
---

Fix several failing `useQuery` hooks of a `Client` refetching each other forever in a shared `Suspense` boundary, without leaving its fallback. An error is now held in the suspense cache while React may retry the render that has read it, because another query was suspended
