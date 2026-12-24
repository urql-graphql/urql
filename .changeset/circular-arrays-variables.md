---
'@urql/core': patch
---

Fix `stringifyVariables` and `extractFiles` throwing `Maximum call stack size exceeded` for self-referencing arrays. Circular arrays are now handled like circular objects.
