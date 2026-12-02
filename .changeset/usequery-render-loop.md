---
'urql': patch
---

Fix `useQuery` freezing the page in an endless render loop with React 18's `createRoot`, when an update switched its variables back to a cached result while it still had other results to render. `useQuery` no longer updates its state during render and ignores results for its previous variables. This also fixes it sometimes showing the previous variables' data after switching to cached variables, and a `useSyncExternalStore` in the same component missing a store change back to its previous value.
