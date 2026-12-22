---
'@urql/core': patch
---

Support CRLF line endings in `text/event-stream` responses. Events that were separated by `\r\n\r\n` were never parsed, and the operation failed with a "No Content" error.
