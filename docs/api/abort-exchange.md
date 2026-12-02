---
title: '@urql/exchange-abort'
order: 12
---

# Abort Exchange

> **Note:** These API docs are deprecated as we now keep TSDocs in all published packages.
> You can view TSDocs while using these packages in your editor, as long as it supports the
> TypeScript Language Server.
> We're planning to replace these API docs with a separate web app soon.

`@urql/exchange-abort` is an exchange for the `urql` GraphQL client that cancels
operations when an [`AbortSignal`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal)
passed to them is aborted.

## Quick Start Guide

First install `@urql/exchange-abort` alongside `urql`:

```sh
yarn add @urql/exchange-abort
# or
npm install --save @urql/exchange-abort
```

Then add it to your `Client`, in front of the `cacheExchange`, the `retryExchange` and any
asynchronous exchanges, like the `fetchExchange`:

```js
import { createClient, cacheExchange, fetchExchange } from 'urql';
import { abortExchange } from '@urql/exchange-abort';

const client = createClient({
  url: 'http://localhost:3000/graphql',
  exchanges: [abortExchange, cacheExchange, fetchExchange],
});
```

Pass a `signal` on the context of a query or subscription to cancel it:

```js
import { isAbortedError } from '@urql/exchange-abort';

const controller = new AbortController();

const result = client.query(TodosQuery, {}, { signal: controller.signal }).toPromise();

controller.abort();

const { error } = await result;
isAbortedError(error); // true
```

With the React bindings, memoize the context so the operation isn't restarted on every render:

```js
const context = useMemo(() => ({ signal }), [signal]);
const [result] = useQuery({ query: TodosQuery, context });
```

`useSubscription` currently keeps `fetching` set to `true` after its subscription was aborted. Check
`isAbortedError(result.error)` to tell that it has ended.

When the signal is aborted, the `abortExchange`:

- sends a `teardown` for the operation to the exchanges after it, which cancels the operation
  there. For instance, the `fetchExchange` aborts its `fetch` call.
- issues an error result for the operation. Its `error.aborted` is `true` and its
  `error.networkError` is an `Error` named `'AbortError'`, with the signal's `reason` as its `cause`.
- sends the `teardown` through the whole exchange pipeline with `client.reexecuteOperation`, which
  ends the operation's result stream and cancels it in the exchanges in front of the
  `abortExchange`. Once the result stream has ended, the `Client` sends its usual `teardown` as
  well.

If the signal has already been aborted, the operation isn't sent at all. Aborting a signal after
the operation has received its final result, or after it has been torn down, does nothing.

The signal is read from `context.signal` and not from `context.fetchOptions`, so it also works with
transports other than `fetch`, and a `fetchOptions` function is never called by this exchange.

### Mutations

Mutations are passed on unchanged and are never cancelled, even when they have a `signal`. A sent
mutation may already have been executed by the API, and identical mutations share a `key`, which
the `Client` and exchanges use to tear operations down.

### Shared queries and subscriptions

The `Client` shares queries and subscriptions that have the same query and variables. Only the
signal of the operation that is sent is used. Aborting it cancels the operation for all of its
consumers, and the signal of a consumer that joins an operation that is already active is ignored.

When a query is reexecuted with the same signal while its previous request is still in flight,
e.g. by a cache exchange, the signal is detached once either request's final result arrives.
Aborting it after that doesn't cancel the other request, which still ends when the query is torn
down. Exchanges like Graphcache deliver a result for the latest operation of a query, so the
`abortExchange` can't tell which request a result belongs to.

With Graphcache, this also happens when the query is reexecuted with a different signal while its
previous request is in flight. The previous request's result is delivered for the new operation, so
the new signal is detached when it arrives. Aborting the new signal after that neither cancels the
new request nor issues an aborted result.

### Restarting an aborted operation

If a query with the same query and variables is started while the aborted result is being
delivered, e.g. from the callback that receives it, the `abortExchange` doesn't send the `teardown`
through the whole pipeline, since it would also end the new query. The aborted request has already
been cancelled by then, so it can't deliver a result to the new query, unless an exchange delayed it
(see [Exchanges that delay operations](#exchanges-that-delay-operations)).

This doesn't work for:

- subscriptions. The `Client` ends a subscription after its final result, and a subscription with
  the same query and variables that's started from that result's callback ends with it. This is
  the same for any other final result of a subscription.
  Start it after the callback has returned instead, e.g. in a `queueMicrotask` callback.
- `client.reexecuteOperation`. The aborted operation has ended, so reexecuting it does nothing.
  Start a new operation instead, e.g. with `client.query`.

### Exchanges that delay operations

The `abortExchange` cancels an operation in the exchanges after it with a `teardown`. An exchange
that delays an operation asynchronously and ignores teardowns meanwhile, like the `contextExchange`
with an asynchronous `getContext` function, may still send the request after the operation was
aborted. The aborted result is delivered nonetheless.

If the query is restarted from the aborted result, the delayed request's response is delivered to the
new query as well. Exchanges such as the `cacheExchange` write it to the cache, so it may replace
the new query's result.

### Retries

Add the `abortExchange` in front of the `retryExchange`, so that aborting also cancels a pending
retry. If it's added after the `retryExchange`, the `retryExchange` treats the aborted result as a
network error and holds it back to retry the operation, so the aborted result is never delivered.
In that case, exclude aborted results in `retryIf`:

```js
retryExchange({
  retryIf: error => !isAbortedError(error) && !!error.networkError,
});
```
