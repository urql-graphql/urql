---
'@urql/exchange-retry': patch
---

Give stacked `retryExchange` instances independent attempt counts and backoff delays so each instance respects its configured retry limit ([#3348](https://github.com/urql-graphql/urql/issues/3348)).
