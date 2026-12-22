// @vitest-environment jsdom

import React from 'react';
import { createRoot } from 'react-dom/client';
import {
  render,
  screen,
  act,
  cleanup,
  fireEvent,
} from '@testing-library/react';
import {
  vi,
  expect,
  it,
  describe,
  afterEach,
  beforeAll,
  beforeEach,
} from 'vitest';
import { pipe, subscribe, makeSubject } from 'wonka';

import {
  gql,
  Client,
  CombinedError,
  Exchange,
  Operation,
  OperationResult,
  createRequest,
  makeOperation,
} from '@urql/core';

import { Provider } from '../context';
import { getCacheForClient } from './cache';
import { useQuery } from './useQuery';

const query = gql`
  query Gifts {
    gifts
  }
`;

const requestKey = createRequest(query, undefined).key;

/** A client whose single exchange records operations and only responds when
 * the test pushes a result, so results can be timed around other events. */
function makeTestClient() {
  const operations: Operation[] = [];
  const results = makeSubject<OperationResult>();

  const responder: Exchange = () => ops$ => {
    pipe(
      ops$,
      subscribe(op => {
        operations.push(op);
      })
    );
    return results.source;
  };

  const client = new Client({
    url: 'http://localhost:3000/graphql',
    suspense: true,
    exchanges: [responder],
  });

  const respond = (data: any) => {
    const queries = operations.filter(op => op.kind === 'query');
    const operation = queries[queries.length - 1];
    if (!operation) throw new Error('No query operation was dispatched');
    results.next({
      operation,
      data,
      stale: false,
      hasNext: false,
    });
  };

  return { client, operations, respond };
}

let renders = 0;

const QueryGifts = () => {
  // Guard against the infinite render loop this suite demonstrates, so a
  // failure is a fast assertion error rather than a hanging test run
  if (++renders > 100) throw new Error('useQuery entered a render loop');

  const [state] = useQuery<{ gifts: string }>({ query });
  return <p>{state.data ? state.data.gifts : 'no data'}</p>;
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
});

describe('useQuery suspense errors', () => {
  const itemQuery = gql`
    query Item($id: ID!) {
      item(id: $id)
    }
  `;

  /** A client that only responds to queries when the test settles them */
  function makeErrorClient() {
    const requests: Record<string, number> = {};
    const inFlight = new Map<string, Operation>();
    const results = makeSubject<OperationResult>();

    const responder: Exchange = () => ops$ => {
      pipe(
        ops$,
        subscribe(op => {
          const { id } = op.variables as { id: string };
          if (op.kind === 'query') {
            requests[id] = (requests[id] || 0) + 1;
            inFlight.set(id, op);
          } else {
            inFlight.delete(id);
          }
        })
      );
      return results.source;
    };

    const client = new Client({
      url: 'http://localhost:3000/graphql',
      suspense: true,
      exchanges: [responder],
    });

    const respond = (id: string, data?: any, hasNext = false) => {
      const operation = inFlight.get(id);
      if (!operation) return;
      if (!hasNext) inFlight.delete(id);
      results.next({
        operation,
        data,
        error: data
          ? undefined
          : new CombinedError({ networkError: new Error('offline') }),
        stale: false,
        hasNext,
      });
    };

    const cancel = (id: string) => {
      const operation = inFlight.get(id)!;
      client.reexecuteOperation(
        makeOperation('teardown', operation, operation.context)
      );
    };

    const settle = (id: string, data?: any) =>
      act(async () => respond(id, data));

    return { client, requests, respond, settle, cancel };
  }

  const Item = ({ id, throws }: { id: string; throws?: boolean }) => {
    const [state] = useQuery({ query: itemQuery, variables: { id } });
    if (throws && state.error) throw state.error;
    return <p>{`${id}: ${state.error ? 'error' : state.data.item}`}</p>;
  };

  class ErrorBoundary extends React.Component<
    React.PropsWithChildren,
    { error: Error | null }
  > {
    state: { error: Error | null } = { error: null };

    static getDerivedStateFromError(error: Error) {
      return { error };
    }

    render() {
      return this.state.error ? (
        <button onClick={() => this.setState({ error: null })}>retry</button>
      ) : (
        this.props.children
      );
    }
  }

  beforeEach(() => {
    vi.spyOn(globalThis.console, 'error').mockImplementation(() => {
      // do nothing
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const itemKey = (id: string) => createRequest(itemQuery, { id }).key;

  /** Renders each item in its own error and suspense boundary */
  const Separate = ({ ids }: { ids: string[] }) => (
    <>
      {ids.map(id => (
        <ErrorBoundary key={id}>
          <React.Suspense fallback={<p>{`loading ${id}`}</p>}>
            <Item id={id} throws />
          </React.Suspense>
        </ErrorBoundary>
      ))}
    </>
  );

  const failOneByOne = async () => {
    const { client, requests, settle } = makeErrorClient();
    const ids = ['a', 'b', 'c'];

    render(
      <Provider value={client}>
        <React.Suspense fallback={<p>loading</p>}>
          {ids.map(id => (
            <Item key={id} id={id} />
          ))}
        </React.Suspense>
      </Provider>
    );

    for (const id of ids) {
      expect(screen.getByText('loading')).toBeTruthy();
      await settle(id);
    }

    expect(screen.queryByText('loading')).toBe(null);
    for (const id of ids) {
      expect(screen.getByText(`${id}: error`)).toBeTruthy();
      // Once to render, and at most once more when the effect subscribes
      expect(requests[id]).toBeLessThanOrEqual(2);
    }
  };

  it('settles when several queries in a boundary fail one by one', async () => {
    await failOneByOne();
  });

  it('settles when React retries later than errors are held at first', async () => {
    const { client, requests, settle } = makeErrorClient();
    const ids = ['a', 'b', 'c'];
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    render(
      <Provider value={client}>
        <React.Suspense fallback={<p>loading</p>}>
          {ids.map(id => (
            <Item key={id} id={id} />
          ))}
        </React.Suspense>
      </Provider>
    );

    for (let i = 0; i < 30 && screen.queryByText('loading'); i++) {
      now += 1500;
      await settle(ids[i % 3]);
    }

    expect(screen.queryByText('loading')).toBe(null);
    for (const id of ids) {
      expect(screen.getByText(`${id}: error`)).toBeTruthy();
      expect(requests[id]).toBeLessThanOrEqual(6);
    }
  });

  it('settles when queries fail after a first, incomplete result', async () => {
    const { client, requests, respond, settle } = makeErrorClient();
    const ids = ['a', 'b', 'c'];
    vi.spyOn(Date, 'now').mockImplementation(() => 0);

    render(
      <Provider value={client}>
        <React.Suspense fallback={<p>loading</p>}>
          {ids.map(id => (
            <Item key={id} id={id} />
          ))}
        </React.Suspense>
      </Provider>
    );

    for (let i = 0; i < 60 && screen.queryByText('loading'); i++) {
      const id = ids[i % 3];
      await act(async () => {
        respond(id, { item: 'item' }, true);
        await Promise.resolve();
        respond(id);
      });
    }

    expect(screen.queryByText('loading')).toBe(null);
    for (const id of ids) {
      await settle(id);
      expect(screen.getByText(`${id}: error`)).toBeTruthy();
      expect(requests[id]).toBeLessThanOrEqual(12);
    }
  });

  it('keeps backing off when a query takes long to fail again', async () => {
    const { client, settle } = makeErrorClient();
    const cache = getCacheForClient(client);
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const App = ({ ids }: { ids: string[] }) => (
      <Provider value={client}>
        <Separate ids={ids} />
      </Provider>
    );

    // `b` remains suspended
    const { rerender } = render(<App ids={['a', 'b']} />);
    await settle('a');
    now += 1000;
    await act(async () => fireEvent.click(screen.getByText('retry')));
    expect(screen.getByText('loading a')).toBeTruthy();

    // Another query renders while `a` is in-flight
    now += 100000;
    rerender(<App ids={['a', 'b', 'c']} />);
    await settle('a');

    now += 1999;
    rerender(<App ids={['a', 'b', 'c', 'd']} />);
    expect(cache.get(itemKey('a'))).toMatchObject({ error: {} });
    now += 1;
    rerender(<App ids={['a', 'b', 'c', 'd', 'e']} />);
    expect(cache.get(itemKey('a'))).toBe(undefined);
  });

  // React yields while rendering slow siblings, so errors may be evicted before
  // another component of the same render reads them
  it('settles when several slow components share failing queries', async () => {
    const isActEnvironment = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;

    const { client, respond } = makeErrorClient();
    const container = document.createElement('div');
    const root = createRoot(container);
    const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

    const Slow = () => {
      for (const end = performance.now() + 20; performance.now() < end; );
      return null;
    };

    try {
      root.render(
        <Provider value={client}>
          <React.Suspense fallback={<p>loading</p>}>
            <Item id="a" />
            <Item id="b" />
            <Slow />
            <Item id="a" />
            <Slow />
            <Item id="a" />
          </React.Suspense>
        </Provider>
      );

      const end = Date.now() + 10000;
      while (!container.textContent && Date.now() < end) await wait(10);
      expect(container.textContent).toBe('loading');
      while (container.textContent === 'loading' && Date.now() < end) {
        respond('a');
        await wait(10);
        respond('b');
        await wait(50);
      }

      expect(container.textContent).toBe('a: errorb: errora: errora: error');
    } finally {
      root.unmount();
      (globalThis as any).IS_REACT_ACT_ENVIRONMENT = isActEnvironment;
    }
  }, 20000);

  it('refetches on each reset while unrelated queries settle', async () => {
    const { client, requests, settle } = makeErrorClient();
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    render(
      <Provider value={client}>
        <Separate ids={['a', 'b', 'c', 'd', 'e']} />
      </Provider>
    );

    await settle('a');
    for (const id of ['b', 'c', 'd']) {
      now += 5000;
      await settle(id, { item: 'item' });
      expect(screen.getByText(`${id}: item`)).toBeTruthy();

      // `e` remains suspended, and another query has only just settled
      now += 100;
      const before = requests.a;
      await act(async () => fireEvent.click(screen.getByText('retry')));
      expect(requests.a).toBeGreaterThan(before);
      await settle('a');
    }
  });

  it('refetches on a reset once an error is not held anymore', async () => {
    const { client, requests, settle } = makeErrorClient();
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    // `b` remains suspended
    render(
      <Provider value={client}>
        <Separate ids={['a', 'b']} />
      </Provider>
    );

    const reset = () =>
      act(async () => fireEvent.click(screen.getByText('retry')));

    for (const hold of [1000, 2000, 4000]) {
      await settle('a');
      const before = requests.a;
      now += hold - 1;
      await reset();
      expect(requests.a).toBe(before);
      now += 1;
      await reset();
      expect(requests.a).toBeGreaterThan(before);
    }

    // It's not held for longer after it has succeeded
    await settle('a', { item: 'item' });
    expect(screen.getByText('a: item')).toBeTruthy();
  });

  it('refetches on each reset of a single failing query, until it keeps failing', async () => {
    const { client, requests, settle } = makeErrorClient();
    vi.spyOn(Date, 'now').mockImplementation(() => 0);

    render(
      <Provider value={client}>
        <Separate ids={['a']} />
      </Provider>
    );

    // The first reset may show the last error again, since its source is still active
    const reset = async () => {
      const before = requests.a;
      for (let i = 0; i < 2 && requests.a === before; i++)
        await act(async () => fireEvent.click(screen.getByText('retry')));
      return requests.a > before;
    };

    let resets = 0;
    do await settle('a');
    while ((await reset()) && ++resets < 50);
    expect(resets).toBeGreaterThanOrEqual(3);
    expect(resets).toBeLessThan(50);
  });

  it('evicts held errors that are never read again', async () => {
    const { client, settle } = makeErrorClient();
    const cache = getCacheForClient(client);
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const App = ({ ids }: { ids: string[] }) => (
      <Provider value={client}>
        <Separate ids={ids} />
      </Provider>
    );

    const { rerender } = render(<App ids={['a', 'b']} />);
    await settle('a');
    expect(cache.get(itemKey('a'))).toMatchObject({ error: {} });

    now += 1000;
    rerender(<App ids={['c']} />);
    expect(cache.get(itemKey('a'))).toBe(undefined);
  });

  it('does not wait for queries that were cancelled while incomplete', async () => {
    const { client, respond, settle, cancel } = makeErrorClient();
    const cache = getCacheForClient(client);

    const App = ({ ids }: { ids: string[] }) => (
      <Provider value={client}>
        <Separate ids={ids} />
      </Provider>
    );

    const { rerender } = render(<App ids={['a', 'b']} />);
    await act(async () => {
      respond('b', { item: 'item' }, true);
      rerender(<App ids={['a']} />);
      cancel('b');
    });

    await settle('a');
    expect(cache.get(itemKey('a'))).toBe(undefined);
  });

  it('does not wait for queries that were torn down synchronously', async () => {
    const { client, settle } = makeErrorClient();
    const cache = getCacheForClient(client);

    pipe(
      client.operations$,
      subscribe(op => {
        if (op.kind === 'query' && (op.variables as any).id === 'b')
          client.reexecuteOperation(makeOperation('teardown', op, op.context));
      })
    );

    render(
      <Provider value={client}>
        <Separate ids={['a', 'b']} />
      </Provider>
    );

    await settle('a');
    expect(cache.get(itemKey('a'))).toBe(undefined);
  });
});
