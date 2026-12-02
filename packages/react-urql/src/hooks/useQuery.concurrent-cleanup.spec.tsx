// @vitest-environment jsdom
// Copy to packages/react-urql/src/hooks/ before running with Vitest.

import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { empty, makeSubject, merge, mergeMap, pipe, tap } from 'wonka';
import { Client, cacheExchange, gql, makeOperation } from '@urql/core';
import type {
  Exchange,
  Operation,
  OperationResult,
  RequestPolicy,
} from '@urql/core';

import { Provider } from '../context';
import { useQuery } from './useQuery';

const Query = gql`
  query Item($id: ID!) {
    item(id: $id) {
      id
      value
    }
  }
`;

const cleanups: (() => void)[] = [];
const reactEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let previousActEnvironment: boolean | undefined;

beforeEach(() => {
  previousActEnvironment = reactEnvironment.IS_REACT_ACT_ENVIRONMENT;
  reactEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
});

afterEach(() => {
  try {
    cleanups
      .splice(0)
      .reverse()
      .forEach(cleanup => cleanup());
  } finally {
    reactEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
});

const setup = ({
  suspense = false,
  cache = false,
}: { suspense?: boolean; cache?: boolean } = {}) => {
  const events: string[] = [];
  const active = new Map<number, Operation>();
  const network = new Map<number, Operation>();
  const results = makeSubject<OperationResult>();
  const idOf = (operation: Operation) => String(operation.variables?.id);
  const record =
    (map: Map<number, Operation>, trace?: string[]) =>
    (operation: Operation) => {
      if (operation.kind === 'query') {
        map.set(operation.key, operation);
        trace?.push(`+${idOf(operation)}:${operation.context.requestPolicy}`);
      } else if (operation.kind === 'teardown') {
        map.delete(operation.key);
        trace?.push(`-${idOf(operation)}`);
      }
    };
  const spy: Exchange =
    ({ forward }) =>
    ops$ =>
      forward(pipe(ops$, tap(record(active, events))));
  const api: Exchange = () => ops$ =>
    merge([
      pipe(
        ops$,
        tap(record(network)),
        mergeMap(() => empty)
      ),
      results.source,
    ]);
  const client = new Client({
    url: 'http://localhost/graphql',
    suspense,
    exchanges: [spy, ...(cache ? [cacheExchange] : []), api],
  });
  const reply = (id: string, value: string) => {
    const operation = [...network.values()].find(op => idOf(op) === id);
    if (!operation) throw new Error(`No network query for ${id}: ${events}`);
    results.next({
      operation,
      data: { item: { __typename: 'Item', id, value } },
      stale: false,
      hasNext: false,
    });
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  let mounted = true;
  const unmount = () => {
    if (mounted) {
      root.unmount();
      mounted = false;
    }
  };
  cleanups.push(() => {
    unmount();
    for (const operation of active.values()) {
      client.reexecuteOperation(
        makeOperation('teardown', operation, operation.context)
      );
    }
    container.remove();
  });
  return {
    activeIds: () => [...active.values()].map(idOf).sort(),
    container,
    events,
    reply,
    render: (node: React.ReactNode) =>
      flushSync(() => root.render(<Provider value={client}>{node}</Provider>)),
    unmount,
  };
};

const waitFor = async (assertion: () => void) => {
  for (let attempt = 0; ; attempt++) {
    try {
      assertion();
      return;
    } catch (error) {
      if (attempt === 99) throw error;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
};

const Item = ({
  id,
  pause,
  policy = 'network-only',
}: {
  id: string;
  pause?: boolean;
  policy?: RequestPolicy;
}) => {
  const [{ data, fetching, stale }] = useQuery({
    query: Query,
    variables: { id },
    pause,
    requestPolicy: policy,
  });
  return <p>{`${id}:${data?.item.value ?? '-'}:${fetching}:${stale}`}</p>;
};

describe('useQuery keeps results React queued before effect cleanup (#3933 follow-up)', () => {
  it('retains the last pre-pause result when React rebases queued updates', async () => {
    const { activeIds, container, render, reply } = setup();
    render(<Item id="a" pause={false} />);
    reply('a', 'initial');
    await waitFor(() =>
      expect(container.textContent).toBe('a:initial:false:false')
    );

    // React batches both results at default priority. The synchronous pause
    // skips those updates, tears down the old effect, then lets React replay them.
    reply('a', 'batch start');
    reply('a', 'batch end');
    render(<Item id="a" pause />);
    expect(activeIds()).toEqual([]);
    await waitFor(() =>
      expect(container.textContent).toBe('a:batch end:false:false')
    );
  });

  it('retains a one-shot result through the StrictMode effect remount', async () => {
    const { container, render, reply } = setup();
    let sent = false;
    const App = () => {
      const [, setYield] = React.useState(false);
      const [{ data }] = useQuery({
        query: Query,
        variables: { id: 'a' },
        requestPolicy: 'network-only',
      });
      React.useEffect(() => {
        if (!sent) {
          sent = true;
          // Give the fiber pending work before delivering the result so
          // React cannot use the eager setState optimization for this result.
          setYield(true);
          reply('a', 'one-shot');
        }
      }, []);
      return <p>{data?.item.value ?? '-'}</p>;
    };

    render(
      <React.StrictMode>
        <App />
      </React.StrictMode>
    );
    await waitFor(() => expect(container.textContent).toBe('one-shot'));
  });
});
