import { pipe, subscribe } from 'wonka';
import type { Client, OperationResult } from '@urql/core';

type CacheEntry = OperationResult | Promise<unknown> | undefined;

interface Cache {
  get(key: number): CacheEntry;
  set(key: number, value: CacheEntry): void;
  clear(key: number): void;
  dispose(key: number): void;
  trackSuspenseSubscription(key: number, release: () => void): () => void;
  releaseSuspenseSubscriptions(key: number): void;
}

interface ClientWithCache extends Client {
  _react?: Cache;
}

export const getCacheForClient = (client: Client): Cache => {
  if (!(client as ClientWithCache)._react) {
    const reclaim = new Set();
    const map = new Map<number, CacheEntry>();
    const suspenseSubscriptions = new Map<number, Set<() => void>>();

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
        return map.get(key);
      },
      set(key, value) {
        reclaim.delete(key);
        map.set(key, value);
      },
      clear(key) {
        reclaim.delete(key);
        map.delete(key);
      },
      dispose(key) {
        reclaim.add(key);
      },
      trackSuspenseSubscription(key, release) {
        let subscriptions = suspenseSubscriptions.get(key);
        if (!subscriptions) {
          subscriptions = new Set();
          suspenseSubscriptions.set(key, subscriptions);
        }
        subscriptions.add(release);
        return () => {
          subscriptions.delete(release);
          if (!subscriptions.size) suspenseSubscriptions.delete(key);
        };
      },
      releaseSuspenseSubscriptions(key) {
        const subscriptions = suspenseSubscriptions.get(key);
        if (subscriptions) subscriptions.forEach(release => release());
      },
    };
  }

  return (client as ClientWithCache)._react!;
};
