// @vitest-environment jsdom

import React from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import { delay, filter, fromValue, mergeMap, pipe, tap } from 'wonka';
import { Client, Exchange, cacheExchange, gql } from '@urql/core';

import { Provider } from '../context';
import { useQuery } from './useQuery';

const ItemQuery = gql`
  query Item($id: ID!) {
    item(id: $id) {
      id
      name
    }
  }
`;

/** Answers every query after a short delay, like an API would */
const apiExchange: Exchange = () => ops$ =>
  pipe(
    ops$,
    filter(operation => operation.kind === 'query'),
    mergeMap(operation =>
      pipe(
        fromValue({
          operation,
          data: {
            item: {
              __typename: 'Item',
              id: operation.variables!.id,
              name: `item ${operation.variables!.id}`,
            },
          },
          stale: false,
          hasNext: false,
        }),
        delay(10)
      )
    )
  );

/** A minimal external store, read like `react-redux`'s `useSelector` reads one */
const makeStore = (initial: string) => {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(value: string) {
      current = value;
      listeners.forEach(listener => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

const cleanups: (() => void)[] = [];

const setup = () => {
  // A render loop never yields to the event loop. Stop forwarding operations
  // past a budget, which ends it, so a regression fails instead of hanging
  const budget = { operations: 0, exceeded: false };
  const budgetExchange: Exchange =
    ({ forward }) =>
    ops$ =>
      forward(
        pipe(
          ops$,
          tap(() => {
            budget.exceeded = ++budget.operations > 100;
          }),
          filter(() => !budget.exceeded)
        )
      );

  const client = new Client({
    url: 'http://localhost:3000/graphql',
    exchanges: [budgetExchange, cacheExchange, apiExchange],
  });

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  cleanups.push(() => {
    root.unmount();
    container.remove();
  });

  const click = (id: string) =>
    (container.querySelector(`#${id}`) as HTMLButtonElement).click();

  return { client, container, root, budget, click };
};

const waitFor = async (assertion: () => void) => {
  for (let tries = 0; ; tries++) {
    try {
      return assertion();
    } catch (error) {
      if (tries > 100) throw error;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
};

describe('useQuery with createRoot', () => {
  let isActEnvironment: unknown;

  beforeAll(() => {
    // Real clicks with real scheduling, since `act()` flushes updates at
    // different priorities than the browser
    isActEnvironment = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
  });

  afterAll(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = isActEnvironment;
  });

  afterEach(() => {
    cleanups.splice(0).forEach(cleanup => cleanup());
  });

  // A click renders at sync priority and skips results that effects dispatched
  // at default priority. React 18 then drops render-phase state updates when it
  // rebases the skipped updates, and `useQuery` used to store a new source and
  // subscribe to it during render. Every render re-dispatched the cached
  // operation, and its result triggered another sync render. (See #3933)
  it('settles when a click switches a query back to a cached result', async () => {
    const { client, container, root, budget, click } = setup();
    const store = makeStore('b');
    let renders = 0;

    const Item = () => {
      renders++;
      const id = React.useSyncExternalStore(store.subscribe, () => store.get());
      const [{ data }] = useQuery({ query: ItemQuery, variables: { id } });
      return <p>Item: {data ? data.item.name : 'loading'}</p>;
    };

    const Sibling = ({ selected }: { selected: boolean }) => {
      renders++;
      const [{ data }] = useQuery({
        query: ItemQuery,
        variables: { id: selected ? 'a' : 'none' },
      });
      return <p>Sibling: {data ? data.item.name : 'loading'}</p>;
    };

    const App = () => {
      const [selected, setSelected] = React.useState(false);
      React.useEffect(() => {
        if (selected) store.set('b');
      }, [selected]);
      return (
        <>
          <button id="show-a" onClick={() => store.set('a')} />
          <button id="select" onClick={() => setSelected(true)} />
          <Sibling selected={selected} />
          <Item />
        </>
      );
    };

    root.render(
      <Provider value={client}>
        <App />
      </Provider>
    );

    await waitFor(() =>
      expect(container.textContent).toBe('Sibling: item noneItem: item b')
    );
    click('show-a');
    await waitFor(() =>
      expect(container.textContent).toBe('Sibling: item noneItem: item a')
    );

    const rendersBeforeClick = renders;
    click('select');
    await waitFor(() =>
      expect(container.textContent).toBe('Sibling: item aItem: item b')
    );

    expect(budget.exceeded).toBe(false);
    expect(renders - rendersBeforeClick).toBeLessThan(20);
  });

  // Reading a query's snapshot during render sends its cached result to the
  // query's other subscribers, which `useQuery` defers until after rendering.
  // A `useQuery` that switched away from that query in the same render used to
  // apply the deferred result after the new variables' cached result, and kept
  // showing the previous variables' data.
  it('ignores results for previous variables that arrive after a switch', async () => {
    const { client, container, root, budget, click } = setup();

    const Item = ({ label, id }: { label: string; id: string }) => {
      const [{ data }] = useQuery({ query: ItemQuery, variables: { id } });
      return (
        <p>
          {label}: {data ? data.item.name : 'loading'}
        </p>
      );
    };

    const App = () => {
      const [step, setStep] = React.useState(0);
      return (
        <>
          <button id="next" onClick={() => setStep(step + 1)} />
          <Item label="Sibling" id={step < 2 ? 'none' : 'a'} />
          <Item label="Item" id={step === 1 ? 'a' : 'b'} />
        </>
      );
    };

    root.render(
      <Provider value={client}>
        <App />
      </Provider>
    );

    await waitFor(() =>
      expect(container.textContent).toBe('Sibling: item noneItem: item b')
    );
    click('next');
    await waitFor(() =>
      expect(container.textContent).toBe('Sibling: item noneItem: item a')
    );
    click('next');
    await waitFor(() =>
      expect(container.textContent).toBe('Sibling: item aItem: item b')
    );

    expect(budget.exceeded).toBe(false);
  });

  // A render-phase state update re-renders the component before committing,
  // which makes React 18 drop `useSyncExternalStore`'s commit of the new
  // snapshot when `getSnapshot` is stable. The component then ignores the store
  // when it changes back to its previous value.
  it('keeps following a store that a stable getSnapshot reads from', async () => {
    const { client, container, root, budget } = setup();
    const store = makeStore('a');

    const Item = () => {
      const id = React.useSyncExternalStore(store.subscribe, store.get);
      const [{ data }] = useQuery({ query: ItemQuery, variables: { id } });
      return <p>Item: {data ? data.item.name : 'loading'}</p>;
    };

    root.render(
      <Provider value={client}>
        <Item />
      </Provider>
    );

    await waitFor(() => expect(container.textContent).toBe('Item: item a'));
    store.set('b');
    await waitFor(() => expect(container.textContent).toBe('Item: item b'));
    store.set('a');
    await waitFor(() => expect(container.textContent).toBe('Item: item a'));

    expect(budget.exceeded).toBe(false);
  });
});
