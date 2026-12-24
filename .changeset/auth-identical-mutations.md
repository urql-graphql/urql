---
'@urql/exchange-auth': patch
---

Fix identical mutations never resolving when several of them were waiting for the authentication to be initialized or refreshed. Only one of them was sent.
