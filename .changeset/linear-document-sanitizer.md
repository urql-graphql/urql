---
'@urql/core': patch
---

Sanitize document strings in linear time. The previous regular expression backtracked exponentially on an unclosed string with many backslashes (for example `"\\\\\\\\…` without a closing quote), so a long document like that could block the thread for seconds or longer. Block strings now also end at their first closing `"""`, rather than at the last one in the document.
