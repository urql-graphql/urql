import { pipe, subscribe } from 'wonka';
import type { Client, OperationResult } from '@urql/core';

type CacheEntry = OperationResult | Promise<unknown> | undefined;

interface Cache {
  get(key: number): CacheEntry;
  set(key: number, value: CacheEntry): void;
  clear(key: number): void;
  dispose(key: number): void;
  /** Reads an entry while rendering, which drops held errors that are outdated */
  read(key: number): CacheEntry;
  /** Stores a promise that will settle, and that a render is about to throw */
  suspend(key: number, promise: Promise<unknown>): void;
  /** Evicts an error after it's been read, or holds it if React may retry */
  releaseError(key: number, error: OperationResult): void;
}

interface HeldError {
  error: OperationResult;
  /** Suspended queries that may be in the same boundary as the error's */
  waitingFor: Set<Promise<unknown>>;
  readAt: number;
}

interface ClientWithCache extends Client {
  _react?: Cache;
}

// React may render a suspended boundary again without a promise settling, to
// prerender siblings. It does so right after it's suspended
const RERENDER_WINDOW = 1000;

// Errors aren't kept in the cache, so that resetting an error boundary refetches
// them. But while a sibling is suspended, React discards a render that has read
// an error, and retries it when the sibling's promise settles. If the retry then
// refetched the error, it'd suspend again, and several failing queries would keep
// evicting each other forever. Hence, errors are held for the queries that were
// suspended when they've been read:
// - While one of these has settled, but hasn't been read again, a read of the
//   error is part of a retry and reuses it.
// - Any other read is a new attempt, e.g. a reset error boundary, and refetches.
// - Once all of them have been read again, the error is evicted.
export const getCacheForClient = (client: Client): Cache => {
  if (!(client as ClientWithCache)._react) {
    const reclaim = new Set();
    const map = new Map<number, CacheEntry>();
    const suspended = new Set<Promise<unknown>>();
    const awaited = new Set<number>();
    const retrying = new Map<number, Promise<unknown>>();
    const held = new Map<number, HeldError>();

    const evict = (key: number) => {
      reclaim.delete(key);
      awaited.delete(key);
      held.delete(key);
      map.delete(key);
    };

    /** Called when a settled promise's query has been read again */
    const finishRetry = (key: number, promise: Promise<unknown>) => {
      if (retrying.get(key) === promise) retrying.delete(key);
      held.forEach((entry, heldKey) => {
        if (entry.waitingFor.delete(promise) && !entry.waitingFor.size)
          evict(heldKey);
      });
    };

    if (client.operations$ /* not available in mocks */) {
      pipe(
        client.operations$,
        subscribe(operation => {
          if (operation.kind === 'teardown' && reclaim.has(operation.key)) {
            evict(operation.key);
          }
        })
      );
    }

    const cache: Cache = ((client as ClientWithCache)._react = {
      get(key) {
        return map.get(key);
      },
      set(key, value) {
        reclaim.delete(key);
        held.delete(key);
        map.set(key, value);
      },
      clear: evict,
      dispose(key) {
        reclaim.add(key);
      },
      read(key) {
        const promise = retrying.get(key);
        // This waits for the render to continue, since it may read held errors
        if (promise) queueMicrotask(() => finishRetry(key, promise));

        const entry = held.get(key);
        if (entry) {
          if (retrying.size) {
            entry.readAt = Date.now();
          } else if (Date.now() - entry.readAt > RERENDER_WINDOW) {
            evict(key);
          }
        }

        return map.get(key);
      },
      suspend(key, promise) {
        cache.set(key, promise);
        awaited.add(key);
        suspended.add(promise);

        const onSettled = () => {
          suspended.delete(promise);
          let isAwaited = false;
          held.forEach(entry => {
            isAwaited = isAwaited || entry.waitingFor.has(promise);
          });
          if (isAwaited) {
            retrying.set(key, promise);
            // The suspended component may have been removed in the meantime
            setTimeout(() => finishRetry(key, promise), RERENDER_WINDOW);
          }
        };

        promise.then(onSettled, onSettled);
      },
      releaseError(key, error) {
        if (map.get(key) !== error) return;

        const waitingFor = new Set(suspended);
        retrying.forEach(promise => waitingFor.add(promise));

        // Errors that never suspended can't cause a render to suspend again
        if (!awaited.has(key) || !waitingFor.size) {
          evict(key);
        } else {
          const entry = held.get(key);
          held.set(key, {
            error,
            waitingFor,
            readAt: entry ? entry.readAt : Date.now(),
          });
        }
      },
    });
  }

  return (client as ClientWithCache)._react!;
};
