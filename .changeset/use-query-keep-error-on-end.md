---
'urql': patch
---

Keep the last result's `data` and `error` in `useQuery`'s state when the query's result source ends by itself, e.g. after it was torn down. Previously, the error was cleared as soon as the source ended.
