---
'urql': patch
---

Fix `useMutation`'s state updating with the results of prior executions when mutations overlap. The state now only reflects the last mutation that was executed, and `fetching` remains `true` until its result arrives. The promises of all executions still resolve with their own results
