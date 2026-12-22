import { pipe, subscribe } from 'wonka';
import type { Client, OperationResult } from '@urql/core';

type CacheEntry = OperationResult | Promise<unknown> | undefined;

interface Cache {
  get(key: number): CacheEntry;
  set(key: number, value: CacheEntry): void;
  clear(key: number): void;
  dispose(key: number): void;
  /** Reads an entry while rendering, which evicts an error that's outdated */
  read(key: number): CacheEntry;
  /** Stores a promise that will settle, and that a render is about to throw */
  suspend(key: number, promise: Promise<unknown>): void;
  /** Evicts an error after it's been read, unless it's still being held */
  releaseError(key: number, error: OperationResult): void;
  /** Called when a component that has read the entry was committed */
  commit(key: number): void;
}

interface Failure {
  /** Increases each time the query fails again without having been committed */
  backoff: number;
  heldUntil: number;
  isRead: boolean;
}

interface ClientWithCache extends Client {
  _react?: Cache;
}

const UNHELD_FAILURES = 8;
const MIN_HOLD = 1000;
const MAX_HOLD = 30000;
// After this time a query's prior failures don't count anymore
const MAX_AGE = 60000;

const isError = (entry: CacheEntry): entry is OperationResult =>
  !!entry && !('then' in entry) && !!entry.error;

// Errors aren't kept in the cache, so that resetting an error boundary refetches
// them. But when a sibling suspends, React discards a render that has read an
// error, and retries it later. If the retry then refetches the error, it suspends
// again, and several failing queries can keep evicting each other forever.
//
// A retry can't be told apart from a reset error boundary while rendering. Hence,
// errors are held for a short time if other queries are suspended, or if a query
// keeps failing. Each time it fails again without having been committed, its error
// is held for twice as long. Eventually, a retry finds all errors in the cache and is committed.
export const getCacheForClient = (client: Client): Cache => {
  if (!(client as ClientWithCache)._react) {
    const reclaim = new Set();
    const map = new Map<number, CacheEntry>();
    const suspended = new Set<Promise<unknown>>();
    const failures = new Map<number, Failure>();

    const evict = (key: number) => {
      reclaim.delete(key);
      map.delete(key);
    };

    const evictOutdated = (now: number) => {
      failures.forEach((failure, key) => {
        if (failure.isRead && now >= failure.heldUntil && isError(map.get(key)))
          evict(key);
        if (now >= failure.heldUntil + MAX_AGE) failures.delete(key);
      });
    };

    if (client.operations$ /* not available in mocks */) {
      pipe(
        client.operations$,
        subscribe(operation => {
          if (operation.kind === 'teardown' && reclaim.has(operation.key)) {
            evict(operation.key);
            failures.delete(operation.key);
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
        map.set(key, value);
        // Once a query succeeds, its prior failures don't matter anymore
        if (value && !('then' in value) && !value.error) failures.delete(key);
      },
      clear: evict,
      dispose(key) {
        reclaim.add(key);
      },
      read(key) {
        evictOutdated(Date.now());
        return map.get(key);
      },
      suspend(key, promise) {
        cache.set(key, promise);
        suspended.add(promise);

        const onSettled = () => {
          suspended.delete(promise);
          if (!isError(map.get(key))) return;

          const prevFailure = failures.get(key);
          // Without other suspended queries, this is likely the only failing one.
          // React may render it again before it commits an error boundary, which
          // can refetch a few times, so those failures mustn't affect a reset
          const backoff = Math.max(
            prevFailure ? prevFailure.backoff + 1 : -UNHELD_FAILURES,
            suspended.size ? 0 : -UNHELD_FAILURES
          );
          const hold =
            backoff < 0 ? 0 : Math.min(MIN_HOLD * 2 ** backoff, MAX_HOLD);
          failures.set(key, {
            backoff,
            heldUntil: Date.now() + hold,
            isRead: false,
          });
        };

        promise.then(onSettled, onSettled);
      },
      releaseError(key, error) {
        if (map.get(key) !== error) return;
        const failure = failures.get(key);
        if (failure && Date.now() < failure.heldUntil) {
          failure.isRead = true;
        } else {
          evict(key);
        }
      },
      commit(key) {
        const failure = failures.get(key);
        if (failure && failure.isRead && isError(map.get(key))) evict(key);
        failures.delete(key);
      },
    });
  }

  return (client as ClientWithCache)._react!;
};
