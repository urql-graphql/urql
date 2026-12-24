---
'@urql/core': patch
---

Fix `extractFiles` skipping files in an object that is referenced more than once in the variables. Such an object was only visited the first time, so the upload map missed the later paths and the server received `null` there.
