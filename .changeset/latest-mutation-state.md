---
'urql': patch
'@urql/preact': patch
'@urql/vue': patch
---

Fix `useMutation`'s state updating with the results of prior executions when mutations overlap. Only results of the last mutation that was executed now update the state, and `fetching` remains `true` until its result arrives. The promises that prior executions returned aren't affected
