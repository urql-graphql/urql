// @vitest-environment jsdom

import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import { filter, makeSubject, merge, pipe, tap } from 'wonka';
import {
  Client,
  Exchange,
  Operation,
  OperationResult,
  gql,
  makeOperation,
} from '@urql/core';

import { Provider } from '../context';
import { useQuery } from './useQuery';
import { useSubscription } from './useSubscription';

const EventSubscription = gql`
  subscription Event($id: ID!) {
    event(id: $id)
  }
`;

const ItemQuery = gql`
  query Item {
    item
  }
`;

const cleanups: (() => void)[] = [];

/** Creates a client that only emits the results that a test pushes */
const setup = (onOperation?: (operation: Operation) => void) => {
  const results = makeSubject<OperationResult>();
  const operations: Operation[] = [];

  const exchange: Exchange = () => ops$ =>
    merge([
      pipe(
        ops$,
        tap(operation => {
          operations.push(operation);
          if (onOperation) onOperation(operation);
        }),
        filter(() => false)
      ) as any,
      results.source,
    ]);

  const client = new Client({
    url: 'http://localhost:3000/graphql',
    exchanges: [exchange],
  });

  const push = (operation: Operation, data: any, hasNext: boolean) =>
    results.next({ operation, data, stale: false, hasNext });

  const latest = (id: string) =>
    operations.filter(
      op => op.kind === 'subscription' && (op.variables as any).id === id
    )[0];

  const container = document.createElement('div');
  const root = createRoot(container);
  cleanups.push(() => root.unmount());

  return { client, operations, push, latest, container, root };
};

const tick = () => new Promise(resolve => setTimeout(resolve, 20));

const accumulate = (prev: string | undefined, data: { event: string }) =>
  (prev || '') + data.event;

describe('useSubscription with createRoot', () => {
  let isActEnvironment: unknown;

  beforeAll(() => {
    // Uses real scheduling, since `act()` flushes updates at different
    // priorities than the browser
    isActEnvironment = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
  });

  afterAll(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = isActEnvironment;
  });

  afterEach(() => {
    cleanups.splice(0).forEach(cleanup => cleanup());
  });

  // React 18 drops render-phase state updates when it rebases updates that a
  // render at a higher priority has skipped. Results of the new source must
  // still be applied, although the state they're based on is outdated
  it('applies results of a new source while a prior result is queued', async () => {
    const { client, push, latest, container, root } = setup();
    let setId: (id: string) => void;

    const Events = () => {
      const [id, _setId] = React.useState('a');
      setId = _setId;
      const [state] = useSubscription(
        { query: EventSubscription, variables: { id } },
        accumulate
      );
      return <>{`${state.data}-${state.fetching}`}</>;
    };

    root.render(
      <Provider value={client}>
        <Events />
      </Provider>
    );

    await tick();
    push(latest('a'), { event: 'A' }, true);
    flushSync(() => setId('b'));
    push(latest('b'), { event: 'B' }, true);
    push(latest('b'), { event: 'C' }, false);

    await tick();
    expect(container.textContent).toBe('ABC-false');
  });

  it('is active when Strict Mode remounts a source that had completed', async () => {
    let completed = false;
    const { client, operations, push, container, root } = setup(operation => {
      if (operation.kind === 'subscription' && !completed) {
        completed = true;
        push(operation, { event: 'A' }, false);
      }
    });

    const Events = () => {
      const [state] = useSubscription({
        query: EventSubscription,
        variables: { id: 'a' },
      });
      return <>{String(state.fetching)}</>;
    };

    root.render(
      <React.StrictMode>
        <Provider value={client}>
          <Events />
        </Provider>
      </React.StrictMode>
    );

    await tick();
    expect(operations.filter(op => op.kind === 'subscription').length).toBe(2);
    expect(container.textContent).toBe('true');
  });

  // Results that arrive while `useQuery` reads its snapshot are deferred
  it('stays inactive when a deferred result is applied after completion', async () => {
    const { client, push, latest, container, root } = setup(operation => {
      if (operation.kind === 'query' && latest('a')) {
        const subscription = latest('a');
        push(subscription, { event: 'A' }, true);
        queueTeardown = () =>
          client.reexecuteOperation(
            makeOperation('teardown', subscription, subscription.context)
          );
      }
    });
    let queueTeardown: undefined | (() => void);
    let setPause: (pause: boolean) => void;

    const Events = () => {
      const [state] = useSubscription(
        { query: EventSubscription, variables: { id: 'a' } },
        accumulate
      );
      return <>{`${state.data}-${state.fetching}`}</>;
    };

    const Item = () => {
      const [pause, _setPause] = React.useState(true);
      setPause = _setPause;
      useQuery({ query: ItemQuery, pause });
      return null;
    };

    root.render(
      <Provider value={client}>
        <Events />
        <Item />
      </Provider>
    );

    await tick();
    flushSync(() => setPause(false));
    expect(queueTeardown).toBeTruthy();
    queueTeardown!();

    await tick();
    expect(container.textContent).toMatch(/^A+-false$/);
  });
});
