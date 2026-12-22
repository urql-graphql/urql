import { pipe, subscribe } from 'wonka';
import type { Client, OperationResult } from '@urql/core';

type CacheEntry = OperationResult | Promise<unknown> | undefined;

interface Cache {
  get(key: number): CacheEntry;
  set(key: number, value: CacheEntry): void;
  clear(key: number): void;
  dispose(key: number): void;
  /** Reads an entry while rendering, which evicts a held error if it's outdated */
  read(key: number): CacheEntry;
  /** Stores a promise that will settle, and that a render is about to throw */
  suspend(key: number, promise: Promise<unknown>): void;
  /** Evicts an error after it's been read, or holds it if React may retry */
  releaseError(key: number, error: OperationResult): void;
  /** Called when a component that has read the entry was committed */
  commit(key: number): void;
}

interface HeldError {
  /** Queries that were suspended when the error was read */
  waitingFor: Set<number>;
  /** Queries of `waitingFor` that settled since, and when they were read again */
  settled: Map<number, number | undefined>;
  readAt: number;
}

interface ClientWithCache extends Client {
  _react?: Cache;
}

const isBrowser = typeof window !== 'undefined';

// React may render a suspended boundary again without a promise settling, to
// prerender siblings. It does so right after it's suspended
const RERENDER_WINDOW = 1000;
// A retry reads all queries of a boundary, but may yield in between
const RETRY_WINDOW = 5000;
// Held errors may never be read again, e.g. if their boundary was removed
const MAX_AGE = 60000;

// Errors aren't kept in the cache, so that resetting an error boundary refetches
// them. But while a sibling is suspended, React discards a render that has read
// an error, and retries it when the sibling's promise settles. If the retry then
// refetched the error, it'd suspend again, and several failing queries would keep
// evicting each other forever. Hence, errors are held for the queries that were
// suspended when they were read:
// - When one of these settles, React may retry, so the error is reused once.
// - When that query's component is committed instead, its boundary has been
//   revealed without the error, so there's no retry to wait for.
// - Any other read is a new attempt, e.g. a reset error boundary, and refetches.
export const getCacheForClient = (client: Client): Cache => {
  if (!(client as ClientWithCache)._react) {
    const reclaim = new Set();
    const map = new Map<number, CacheEntry>();
    const suspended = new Map<number, Promise<unknown>>();
    const awaited = new Set<number>();
    const held = new Map<number, HeldError>();

    const evict = (key: number) => {
      reclaim.delete(key);
      awaited.delete(key);
      held.delete(key);
      map.delete(key);
    };

    /** Returns whether React may be retrying a render that has read the error */
    const isRetry = (entry: HeldError, now: number) => {
      let result = false;
      entry.settled.forEach(readAt => {
        result = result || readAt == null || now - readAt <= RETRY_WINDOW;
      });
      return result;
    };

    /** Evicts errors that can't be reused anymore */
    const evictOutdated = (now: number) => {
      held.forEach((entry, key) => {
        const age = now - entry.readAt;
        if (
          age > MAX_AGE ||
          (age > RERENDER_WINDOW &&
            !entry.waitingFor.size &&
            !isRetry(entry, now))
        )
          evict(key);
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
        const now = Date.now();

        const entry = held.get(key);
        if (entry) {
          if (isRetry(entry, now)) {
            entry.settled.clear();
            entry.readAt = now;
          } else if (now - entry.readAt > RERENDER_WINDOW) {
            evict(key);
          }
        }

        held.forEach(other => {
          if (other.settled.has(key) && other.settled.get(key) == null)
            other.settled.set(key, now);
        });

        return map.get(key);
      },
      suspend(key, promise) {
        cache.set(key, promise);
        awaited.add(key);
        suspended.set(key, promise);

        const onSettled = () => {
          if (suspended.get(key) !== promise) return;
          suspended.delete(key);
          held.forEach(entry => {
            if (entry.waitingFor.delete(key)) entry.settled.set(key, undefined);
          });
        };

        promise.then(onSettled, onSettled);
      },
      releaseError(key, error) {
        const now = Date.now();
        evictOutdated(now);
        if (map.get(key) !== error) return;

        // Errors that never suspended can't cause a render to suspend again, and
        // on the server, React doesn't retry components that have rendered
        if (!isBrowser || !awaited.has(key) || !suspended.size) {
          evict(key);
        } else {
          const entry = held.get(key);
          held.set(key, {
            waitingFor: new Set(suspended.keys()),
            settled: entry ? entry.settled : new Map(),
            readAt: entry ? entry.readAt : now,
          });
        }
      },
      commit(key) {
        if (held.has(key)) evict(key);
        held.forEach((entry, heldKey) => {
          if (
            entry.settled.delete(key) &&
            !entry.settled.size &&
            !entry.waitingFor.size
          )
            evict(heldKey);
        });
      },
    });
  }

  return (client as ClientWithCache)._react!;
};
