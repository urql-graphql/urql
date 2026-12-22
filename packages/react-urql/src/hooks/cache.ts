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
  /** Stores the promise of a query that a render is about to suspend for */
  suspend(key: number, promise: Promise<unknown>): void;
  /** Evicts an error after it's been read, unless it's still being held */
  releaseError(key: number, error: OperationResult): void;
  /** Called when a component that has read the entry was committed */
  commit(key: number): void;
}

/** A query that has suspended and hasn't succeeded or been committed since */
interface Attempt {
  /** Whether the query is still waiting for its error or its complete result */
  isPending: boolean;
  /** Increases each time the query fails */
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
// After this time without a request, a query's prior failures don't count anymore
const MAX_AGE = 60000;

const isError = (entry: CacheEntry): entry is OperationResult =>
  !!entry && !('then' in entry) && !!entry.error;

// Errors aren't kept in the cache, so that resetting an error boundary refetches
// them. But when a sibling suspends, React discards a render that has read an
// error, and retries it later. If the retry then refetches the error, it suspends
// again, and several failing queries can keep evicting each other forever.
//
// A retry can't be told apart from a reset error boundary while rendering. Hence,
// errors are held for a short time if other queries are pending, or if a query
// keeps failing. Each time it fails again without having been committed, its error
// is held for twice as long. Eventually, a retry finds all errors in the cache and
// is committed.
export const getCacheForClient = (client: Client): Cache => {
  if (!(client as ClientWithCache)._react) {
    const reclaim = new Set();
    const map = new Map<number, CacheEntry>();
    const attempts = new Map<number, Attempt>();

    const evict = (key: number) => {
      reclaim.delete(key);
      map.delete(key);
    };

    /** Evicts errors that aren't held anymore, unless they haven't been read */
    const evictOutdated = (now: number) => {
      attempts.forEach((attempt, key) => {
        if (attempt.isPending || now < attempt.heldUntil) return;
        // Refetching may emit the last error again, which is evicted as well
        if (attempt.isRead && isError(map.get(key))) evict(key);
        if (now >= attempt.heldUntil + MAX_AGE) attempts.delete(key);
      });
    };

    const holdError = (key: number, attempt: Attempt) => {
      let hasPending = false;
      attempts.forEach((other, otherKey) => {
        hasPending = hasPending || (other.isPending && otherKey !== key);
      });

      // Without other pending queries, this is likely the only failing one. React
      // may render it again before it commits an error boundary, which can
      // refetch a few times, so those failures mustn't affect a reset
      attempt.backoff = Math.max(
        attempt.backoff + 1,
        hasPending ? 0 : -UNHELD_FAILURES
      );
      attempt.heldUntil =
        Date.now() +
        (attempt.backoff < 0
          ? 0
          : Math.min(MIN_HOLD * 2 ** attempt.backoff, MAX_HOLD));
      attempt.isPending = false;
      attempt.isRead = false;
    };

    if (client.operations$ /* not available in mocks */) {
      pipe(
        client.operations$,
        subscribe(operation => {
          if (operation.kind !== 'teardown') return;
          // The query may be cancelled before its result was complete
          const attempt = attempts.get(operation.key);
          if (attempt) attempt.isPending = false;
          if (reclaim.has(operation.key)) {
            evict(operation.key);
            attempts.delete(operation.key);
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

        const attempt = attempts.get(key);
        if (!attempt || !value || 'then' in value) return;
        // Errors may arrive after a first, incomplete result
        if (value.error) {
          if (attempt.isPending) holdError(key, attempt);
        } else if (!value.hasNext && !value.stale) {
          attempts.delete(key);
        }
      },
      clear(key) {
        const attempt = attempts.get(key);
        if (attempt) attempt.isPending = false;
        evict(key);
      },
      dispose(key) {
        reclaim.add(key);
      },
      read(key) {
        evictOutdated(Date.now());
        return map.get(key);
      },
      suspend(key, promise) {
        cache.set(key, promise);
        const attempt = attempts.get(key);
        if (attempt) {
          attempt.isPending = true;
        } else {
          attempts.set(key, {
            isPending: true,
            backoff: -Infinity,
            heldUntil: 0,
            isRead: false,
          });
        }
      },
      releaseError(key, error) {
        if (map.get(key) !== error) return;
        const attempt = attempts.get(key);
        if (attempt && Date.now() < attempt.heldUntil) {
          attempt.isRead = true;
        } else {
          evict(key);
        }
      },
      commit(key) {
        const attempt = attempts.get(key);
        attempts.delete(key);
        if (attempt && attempt.isRead && isError(map.get(key))) evict(key);
      },
    });
  }

  return (client as ClientWithCache)._react!;
};
