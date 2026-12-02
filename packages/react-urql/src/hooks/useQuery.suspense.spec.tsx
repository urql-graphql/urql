// @vitest-environment jsdom

import React from 'react';
import { render, screen, act, cleanup, waitFor } from '@testing-library/react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { vi, expect, it, describe, afterEach, beforeAll } from 'vitest';
import { pipe, subscribe, makeSubject } from 'wonka';

import {
  gql,
  Client,
  CombinedError,
  Exchange,
  Operation,
  OperationResult,
  RequestPolicy,
  cacheExchange,
  createRequest,
  makeOperation,
} from '@urql/core';
import { cacheExchange as graphcacheExchange } from '@urql/exchange-graphcache';

import { Provider } from '../context';
import { getCacheForClient } from './cache';
import { useQuery } from './useQuery';

const query = gql`
  query Gifts($id: ID) {
    gifts(id: $id)
  }
`;

const requestKey = createRequest(query, undefined).key;

/** Record operations that reach the responder and let each test push results. */
function makeTestClient(cache?: 'doc' | 'graph') {
  const operations: Operation[] = [];
  const active = new Set<number>();
  const results = makeSubject<OperationResult>();

  const responder: Exchange = () => ops$ => {
    pipe(
      ops$,
      subscribe(op => {
        operations.push(op);
        if (op.kind === 'query') active.add(op.key);
        else if (op.kind === 'teardown') active.delete(op.key);
      })
    );
    return results.source;
  };

  const client = new Client({
    url: 'http://localhost:3000/graphql',
    suspense: true,
    exchanges: [
      ...(cache === 'graph'
        ? [graphcacheExchange({})]
        : cache === 'doc'
          ? [cacheExchange]
          : []),
      responder,
    ],
  });

  const respond = (
    data: { gifts: string } | undefined,
    result?: Partial<
      Pick<OperationResult, 'operation' | 'stale' | 'hasNext' | 'error'>
    >
  ) => {
    const queries = operations.filter(op => op.kind === 'query');
    const operation = queries[queries.length - 1];
    if (!operation) throw new Error('No query operation was dispatched');
    results.next({
      operation,
      data,
      stale: false,
      hasNext: false,
      ...result,
    });
  };

  return { client, operations, active, respond };
}

let renders = 0;

const QueryGifts = ({
  id,
  requestPolicy,
  children,
}: {
  id?: string;
  requestPolicy?: RequestPolicy;
  children?: React.ReactNode;
}) => {
  // Guard against the infinite render loop this suite demonstrates, so a
  // failure is a fast assertion error rather than a hanging test run
  if (++renders > 100) throw new Error('useQuery entered a render loop');

  const [state] = useQuery<{ gifts: string }>({
    query,
    variables: id ? { id } : undefined,
    requestPolicy,
  });
  return (
    <p data-fetching={state.fetching} data-stale={state.stale}>
      {state.data?.gifts ?? state.error?.networkError?.message ?? 'no data'}
      {children}
    </p>
  );
};

const SlowSibling = () => {
  const end = performance.now() + 3;
  while (performance.now() < end) {
    // Let the retry span multiple Scheduler slices across siblings.
  }
  return null;
};

describe('useQuery suspense cache recovery', () => {
  beforeAll(() => {
    vi.spyOn(globalThis.console, 'error').mockImplementation(() => {
      // do nothing
    });
  });

  afterEach(() => {
    cleanup();
    renders = 0;
  });

  // While a suspended query is in-flight, its suspense promise is only
  // resolved by the subscription `getSnapshot` opened on the operation's
  // result source. A `teardown` operation for the same key (another consumer
  // unmounting or re-executing, an exchange cancelling in-flight operations)
  // ends that source without a result: the promise then never resolves, stays
  // in the per-client suspense cache, and is re-thrown on every future
  // render. The component can never leave its Suspense fallback again — in an
  // app this freezes every navigation that re-renders the tree.
  it('recovers when the operation is torn down while suspended', async () => {
    const { client, operations, respond } = makeTestClient();

    render(
      <Provider value={client}>
        <React.Suspense fallback={<p>loading</p>}>
          <QueryGifts />
        </React.Suspense>
      </Provider>
    );

    expect(screen.getByText('loading')).toBeTruthy();
    const queryOps = () => operations.filter(op => op.kind === 'query');
    expect(queryOps().length).toBe(1);

    // The operation is torn down before its result arrives
    await act(async () => {
      client.reexecuteOperation(
        makeOperation('teardown', queryOps()[0], queryOps()[0].context)
      );
    });

    // The suspended consumer is still waiting: it must re-execute the query,
    // instead of hanging onto a promise that can no longer resolve
    expect(queryOps().length).toBe(2);

    await act(async () => {
      respond({ gifts: 'gifts' });
    });

    expect(screen.getByText('gifts')).toBeTruthy();
  });

  // If a suspense cache entry is (or becomes) a settled promise — e.g. after
  // the owning subscription died in a race between resolution and teardown —
  // `useQuery` re-throws that same promise on every render. React re-attaches
  // a ping listener to it each attempt, which fires immediately because the
  // promise is already settled: an unbounded, synchronous render loop that
  // freezes the tab (rendering hundreds of times per second with no commits).
  // Reading a settled thenable must instead be treated as a cache miss.
  it('does not loop rendering on a settled suspense cache entry', async () => {
    const { client, respond } = makeTestClient();

    getCacheForClient(client).set(
      requestKey,
      Promise.resolve({ data: { gifts: 'stale' } })
    );

    render(
      <Provider value={client}>
        <React.Suspense fallback={<p>loading</p>}>
          <QueryGifts />
        </React.Suspense>
      </Provider>
    );

    // Let the settled promise's microtasks (React's retry pings) flush
    await act(async () => {});

    expect(renders).toBeLessThan(50);

    await act(async () => {
      respond({ gifts: 'gifts' });
    });

    expect(screen.getByText('gifts')).toBeTruthy();
  });

  it.each([false, true])(
    'tears down an abandoned query after its final result (StrictMode: %s)',
    async strict => {
      const { client, operations, active, respond } = makeTestClient();
      const show = (id: string) => {
        const tree = (
          <Provider value={client}>
            <React.Suspense fallback={<p>loading</p>}>
              <QueryGifts id={id} requestPolicy="network-only" />
            </React.Suspense>
          </Provider>
        );
        return strict ? <React.StrictMode>{tree}</React.StrictMode> : tree;
      };

      const { rerender, unmount } = render(show('a'));
      expect(screen.getByText('loading')).toBeTruthy();
      rerender(show('b'));
      expect(screen.getByText('loading')).toBeTruthy();
      const [a, b] = operations.filter(op => op.kind === 'query');
      expect([...active]).toEqual([a.key, b.key]);

      await act(async () => {
        respond({ gifts: 'B' });
      });
      const result = screen.getByText('B');
      // StrictMode remounts the effect after the initial subscription handoff.
      expect(result.dataset).toMatchObject(
        strict
          ? { fetching: 'true', stale: 'false' }
          : { fetching: 'false', stale: 'true' }
      );
      expect(active.has(b.key)).toBe(true);

      vi.useFakeTimers();
      try {
        await act(async () => {
          respond({ gifts: 'A' }, { operation: a });
        });
        vi.runOnlyPendingTimers();
        expect([...active]).toEqual([b.key]);
      } finally {
        vi.useRealTimers();
      }
      unmount();
      expect([...active]).toEqual([]);
      expect(
        operations.filter(op => op.kind === 'teardown' && op.key === a.key)
      ).toHaveLength(1);
    }
  );

  it('releases the render subscription after a committed incremental query finishes', async () => {
    const { client, active, respond } = makeTestClient();
    const { unmount } = render(
      <Provider value={client}>
        <React.Suspense fallback={<p>loading</p>}>
          <QueryGifts />
        </React.Suspense>
      </Provider>
    );
    expect(screen.getByText('loading')).toBeTruthy();

    await act(async () => {
      respond({ gifts: 'stale' }, { stale: true, hasNext: true });
      expect([...active]).toEqual([requestKey]);
      respond({ gifts: 'partial' }, { hasNext: true });
      expect([...active]).toEqual([requestKey]);
    });

    expect(screen.getByText('partial')).toBeTruthy();
    await act(async () => {
      respond({ gifts: 'final' });
    });

    expect(screen.getByText('final')).toBeTruthy();
    unmount();
    expect(active.size).toBe(0);
  });

  it.each([
    { cache: 'doc', requestPolicy: 'network-only', stale: true, requests: 2 },
    { cache: 'graph', requestPolicy: 'network-only', stale: true, requests: 2 },
    { cache: 'doc', requestPolicy: 'cache-first', stale: false, requests: 1 },
    { cache: 'graph', requestPolicy: 'cache-first', stale: false, requests: 1 },
    {
      cache: 'doc',
      requestPolicy: 'cache-and-network',
      stale: true,
      requests: 2,
    },
    {
      cache: 'graph',
      requestPolicy: 'cache-and-network',
      stale: true,
      requests: 2,
    },
  ] as const)(
    'preserves committed $requestPolicy results with $cache cache',
    async ({ cache, requestPolicy, stale, requests }) => {
      const { client, operations, respond } = makeTestClient(cache);
      render(
        <Provider value={client}>
          <React.Suspense fallback={<p>loading</p>}>
            <QueryGifts requestPolicy={requestPolicy} />
          </React.Suspense>
        </Provider>
      );
      expect(screen.getByText('loading')).toBeTruthy();

      await act(async () => {
        respond({ gifts: 'gifts' });
      });

      expect(screen.getByText('gifts').dataset).toMatchObject({
        fetching: 'false',
        stale: String(stale),
      });
      expect(operations.filter(op => op.kind === 'query')).toHaveLength(
        requests
      );
    }
  );

  it.each([
    { cache: undefined, requests: 2 },
    { cache: 'doc', requests: 2 },
    { cache: 'graph', requests: 1 },
  ] as const)(
    'preserves committed error results with cache $cache',
    async ({ cache, requests }) => {
      const { client, operations, respond } = makeTestClient(cache);
      render(
        <Provider value={client}>
          <React.Suspense fallback={<p>loading</p>}>
            <QueryGifts />
          </React.Suspense>
        </Provider>
      );
      expect(screen.getByText('loading')).toBeTruthy();

      await act(async () => {
        respond(undefined, {
          error: new CombinedError({ networkError: new Error('test error') }),
        });
      });

      const { fetching, stale } = screen.getByText('test error').dataset;
      expect({
        fetching,
        stale,
        requests: operations.filter(op => op.kind === 'query').length,
      }).toEqual({ fetching: 'false', stale: 'true', requests });
    }
  );

  it.each([
    { retry: 'nested', error: false, requests: 2 },
    { retry: 'nested', error: true, requests: 1 },
    { retry: 'slow', error: false, requests: 2 },
    { retry: 'slow', error: true, requests: 1 },
  ])(
    'preserves committed Graphcache results after a $retry retry (error: $error)',
    async ({ retry, error, requests }) => {
      const { client, operations, respond } = makeTestClient('graph');
      const container = document.body.appendChild(
        document.createElement('div')
      );
      const root = createRoot(container);
      const pending = new Promise<never>(() => {
        // Keep the inner fallback visible when the outer boundary retries.
      });
      const Pending = () => {
        throw pending;
      };

      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
      try {
        // Flush the initial fallback only. The reply, retry, and effects
        // run on React's scheduler outside of act().
        flushSync(() =>
          root.render(
            <Provider value={client}>
              <React.Suspense fallback="outer fallback">
                <QueryGifts
                  requestPolicy={error ? 'cache-first' : 'network-only'}
                >
                  {retry === 'nested' && (
                    <React.Suspense fallback={<span>inner fallback</span>}>
                      <Pending />
                    </React.Suspense>
                  )}
                </QueryGifts>
                {retry === 'slow' &&
                  Array.from({ length: 10 }, (_, index) => (
                    <SlowSibling key={index} />
                  ))}
              </React.Suspense>
            </Provider>
          )
        );
        expect(container.textContent).toBe('outer fallback');

        if (error) {
          respond(undefined, {
            error: new CombinedError({ networkError: new Error('test error') }),
          });
        } else {
          respond({ gifts: 'gifts' });
        }

        await waitFor(() => {
          const result = container.querySelector('p');
          expect({
            text: result?.textContent,
            fetching: result?.dataset.fetching,
            stale: result?.dataset.stale,
            requests: operations.filter(op => op.kind === 'query').length,
          }).toEqual({
            text:
              (error ? 'test error' : 'gifts') +
              (retry === 'nested' ? 'inner fallback' : ''),
            fetching: 'false',
            stale: 'true',
            requests,
          });
        });
      } finally {
        root.unmount();
        container.remove();
        vi.unstubAllGlobals();
      }
    }
  );
});
