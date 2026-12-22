import { pipe, subscribe } from 'wonka';
import type { Client, OperationResult } from '@urql/core';

type CacheEntry = OperationResult | Promise<unknown> | undefined;

interface Cache {
  get(key: number): CacheEntry;
  set(key: number, value: CacheEntry): void;
  clear(key: number): void;
  dispose(key: number): void;
  /** Evicts an error that has been read, or holds it for React's next retry */
  releaseError(key: number, error: OperationResult): void;
}

interface ClientWithCache extends Client {
  _react?: Cache;
}

// React retries a suspended render right after one of its promises settles, so
// a held error that's read any later is read by a new attempt to render, e.g.
// after an error boundary was reset, and must be refetched
const RETRY_WINDOW = 1000;

export const getCacheForClient = (client: Client): Cache => {
  if (!(client as ClientWithCache)._react) {
    const reclaim = new Set();
    const map = new Map<number, CacheEntry>();
    const pending = new Set<CacheEntry>();
    const heldErrors = new WeakSet<OperationResult>();
    let lastSettled = 0;

    if (client.operations$ /* not available in mocks */) {
      pipe(
        client.operations$,
        subscribe(operation => {
          if (operation.kind === 'teardown' && reclaim.has(operation.key)) {
            reclaim.delete(operation.key);
            map.delete(operation.key);
          }
        })
      );
    }

    (client as ClientWithCache)._react = {
      get(key) {
        const entry = map.get(key);
        if (
          entry &&
          heldErrors.has(entry as OperationResult) &&
          Date.now() - lastSettled > RETRY_WINDOW
        ) {
          map.delete(key);
          return undefined;
        }
        return entry;
      },
      set(key, value) {
        reclaim.delete(key);
        map.set(key, value);
        if (value && 'then' in value) {
          const onSettled = () => {
            pending.delete(value);
            lastSettled = Date.now();
          };
          pending.add(value);
          value.then(onSettled, onSettled);
        }
      },
      clear(key) {
        reclaim.delete(key);
        map.delete(key);
      },
      dispose(key) {
        reclaim.add(key);
      },
      releaseError(key, error) {
        if (map.get(key) !== error) {
          return;
        } else if (pending.size) {
          heldErrors.add(error);
        } else {
          reclaim.delete(key);
          map.delete(key);
        }
      },
    };
  }

  return (client as ClientWithCache)._react!;
};
