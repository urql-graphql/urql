import type {
  CombinedError,
  Exchange,
  Operation,
  OperationResult,
} from '@urql/core';
import { makeErrorResult, makeOperation } from '@urql/core';
import { filter, map, makeSubject, merge, pipe, onPush, share } from 'wonka';

/** A {@link CombinedError} for an `Operation` that was cancelled by its `AbortSignal`.
 *
 * @remarks
 * The {@link abortExchange} sets `aborted` to `true` on the `error` of the result it
 * issues for a cancelled `Operation`. Its `networkError` is an `Error` with the
 * name `'AbortError'` and with the signal's `reason` set as its `cause`.
 */
export interface AbortedError extends CombinedError {
  aborted: true;
  networkError: Error;
}

/** Returns whether an `OperationResult`'s `error` was issued by the {@link abortExchange}.
 *
 * @param error - The `error` of an `OperationResult`.
 * @returns `true` when the `Operation` was cancelled by its `AbortSignal`.
 */
export const isAbortedError = (
  error: CombinedError | null | undefined
): error is AbortedError => !!error && (error as AbortedError).aborted === true;

const makeAbortedResult = (
  operation: Operation,
  signal: AbortSignal
): OperationResult => {
  const networkError = new Error('The operation was aborted.');
  networkError.name = 'AbortError';
  (networkError as Error & { cause?: unknown }).cause = signal.reason;
  const result = makeErrorResult(operation, networkError);
  (result.error as AbortedError).aborted = true;
  return result;
};

interface Listener {
  signal: AbortSignal;
  /** The latest forwarded `Operation` with this signal */
  operation: Operation;
  onAbort(): void;
}

/** Exchange cancelling queries and subscriptions when the `AbortSignal` on their context is aborted.
 *
 * @remarks
 * The `abortExchange` reads an `AbortSignal` from `operation.context.signal`, which
 * you can pass per operation, e.g. `client.query(query, variables, { signal })`.
 *
 * When the signal is aborted while a query or subscription is active, the exchange
 * sends a `teardown` for it to the next exchanges, e.g. the `fetchExchange` aborts its
 * ongoing `fetch` call. It then issues an error result for it, with `error.aborted` set
 * to `true`, and sends the `teardown` through the whole exchange pipeline with
 * `client.reexecuteOperation`, which ends the `Operation`'s result source. This last
 * step is skipped when an `Operation` with the same `key` is started while the error
 * result is being delivered, e.g. to restart a query, so that it isn't ended as well.
 *
 * When the signal has already been aborted when an `Operation` is received, the
 * `Operation` isn't forwarded and the same error result and `teardown` are issued.
 *
 * Aborting the signal after an `Operation` has received its final result, or after
 * it has been torn down, does nothing.
 *
 * Mutations are passed through unchanged and are never cancelled. A sent mutation
 * may already have run on the API, and the `Client` and exchanges tear operations
 * down by their `key`, which identical mutations share.
 *
 * Note that the `Client` deduplicates queries and subscriptions with the same `key`
 * (i.e. the same query and variables). Aborting a signal cancels the `Operation` for
 * all its consumers. When the same `key` is reexecuted while a request is in flight,
 * the signal is detached once either request's final result arrives. With Graphcache,
 * this also applies when the reexecuted `Operation` has a different signal.
 *
 * The `abortExchange` should be added in front of the `cacheExchange`, the
 * `retryExchange`, and any asynchronous exchanges, such as the `fetchExchange`.
 *
 * @example
 * ```ts
 * import { Client, cacheExchange, fetchExchange } from '@urql/core';
 * import { abortExchange } from '@urql/exchange-abort';
 *
 * const client = new Client({
 *   url: '/graphql',
 *   exchanges: [abortExchange, cacheExchange, fetchExchange],
 * });
 *
 * const controller = new AbortController();
 * client.query(QUERY, {}, { signal: controller.signal }).toPromise();
 * controller.abort();
 * ```
 */
export const abortExchange: Exchange = ({ client, forward }) => {
  const aborted = makeSubject<OperationResult>();
  const teardowns = makeSubject<Operation>();
  const listeners = new Map<number, Listener>();
  // Keys with an abort result being delivered, set to `true` when another
  // operation for the key is forwarded meanwhile
  const delivering = new Map<number, boolean>();
  // Aborts are deferred while an operation is being forwarded, since a
  // downstream exchange may not be subscribed to teardowns for it yet
  let forwarding = 0;
  let deferred: Listener[] = [];
  // The teardown that is being sent upstream after it was sent downstream
  let reexecuting: Operation | undefined;

  const removeListener = (key: number) => {
    const listener = listeners.get(key);
    if (listener) {
      listeners.delete(key);
      listener.signal.removeEventListener('abort', listener.onAbort);
    }
  };

  const abort = (operation: Operation, signal: AbortSignal) => {
    const { key } = operation;
    const teardown = makeOperation('teardown', operation, operation.context);
    removeListener(key);
    // Cancel the request downstream first, so it can't deliver results to or
    // write to caches for an operation that is started from the abort result
    teardowns.next(teardown);
    // Aborts may be nested when an abort result's callback starts and aborts
    // another operation for the key, so the outer delivery's flag is restored
    const outer = delivering.get(key);
    delivering.set(key, false);
    aborted.next(makeAbortedResult(operation, signal));
    const replaced = delivering.get(key)!;
    if (outer === undefined) {
      delivering.delete(key);
    } else {
      delivering.set(key, outer || replaced);
    }
    // An operation for the same key that was sent while the result was being
    // delivered (e.g. a refetch) shares the result source, which the teardown
    // would end
    if (!replaced) {
      reexecuting = teardown;
      client.reexecuteOperation(teardown);
      reexecuting = undefined;
    }
  };

  const flushDeferred = () => {
    const pending = deferred;
    deferred = [];
    for (const listener of pending) {
      if (listeners.get(listener.operation.key) === listener)
        abort(listener.operation, listener.signal);
    }
  };

  const processOperation = (operation: Operation): Operation | null => {
    const { key } = operation;
    if (operation.kind === 'teardown') {
      removeListener(key);
      return operation !== reexecuting ? operation : null;
    } else if (operation.kind === 'mutation') {
      return operation;
    }

    const signal: AbortSignal | undefined = operation.context.signal;
    const listener = listeners.get(key);
    if (listener && listener.signal !== signal) removeListener(key);

    if (signal && signal.aborted) {
      abort(operation, signal);
      return null;
    }

    if (delivering.has(key)) delivering.set(key, true);

    if (listener && listener.signal === signal) {
      listener.operation = operation;
    } else if (signal) {
      const newListener: Listener = {
        signal,
        operation,
        onAbort() {
          if (forwarding) {
            deferred.push(newListener);
          } else {
            abort(newListener.operation, signal);
          }
        },
      };
      listeners.set(key, newListener);
      signal.addEventListener('abort', newListener.onAbort);
    }

    return operation;
  };

  return operations$ => {
    const forward$ = pipe(
      operations$,
      map(processOperation),
      filter((operation): operation is Operation => !!operation),
      onPush(() => {
        forwarding++;
      }),
      share
    );

    const results$ = pipe(
      forward(merge([forward$, teardowns.source])),
      onPush(result => {
        // Once the operation has received its final result, aborting does nothing
        const { key, context } = result.operation;
        const listener = listeners.get(key);
        if (
          listener &&
          listener.signal === context.signal &&
          !result.hasNext &&
          !result.stale
        ) {
          removeListener(key);
        }
      })
    );

    // Subscribed after `forward`, so this runs once each operation has been forwarded
    const forwarded$ = pipe(
      forward$,
      onPush(() => {
        if (!--forwarding) flushDeferred();
      }),
      filter((_x): _x is never => false)
    );

    return merge([results$, aborted.source, forwarded$]);
  };
};
