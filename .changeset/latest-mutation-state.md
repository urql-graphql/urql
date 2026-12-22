---
'urql': patch
'@urql/preact': patch
'@urql/vue': patch
---

Fix `useMutation`'s state updating with the results of prior executions when mutations overlap. The state now only reflects the last mutation that was executed, and `fetching` remains `true` until its result arrives. The promises that prior executions returned aren't affected
