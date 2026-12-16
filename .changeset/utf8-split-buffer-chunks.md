---
'@urql/core': patch
---

Fix multi-byte characters being corrupted when a `Buffer` chunk of a streamed (SSE or multipart) response ends in the middle of the character. `Buffer` chunks are now decoded with the same streaming `TextDecoder` as other chunks.
