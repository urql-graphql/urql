// @vitest-environment jsdom

import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import { filter, makeSubject, merge, never, pipe, tap } from 'wonka';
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
    operations
      .filter(
        op => op.kind === 'subscription' && (op.variables as any).id === id
      )
      .pop()!;

  const container = document.createElement('div');
  const root = createRoot(container);
  cleanups.push(() => root.unmount());

  return { client, operations, push, latest, container, root };
};

/** Lets React finish its scheduled work, which may take several tasks. This doesn't
 * wait for a fixed time, since timers may all be late on a slow machine */
const tick = async () => {
  for (let i = 0; i < 20; i++) {
    await new Promise(resolve => setTimeout(resolve, 1));
    await new Promise(resolve => setImmediate(resolve));
  }
};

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
      if (operation.kind === 'query' && !queueTeardown) {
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
    expect(container.textContent).toBe('A-false');
  });

  it('keeps a deferred result when it is cleaned up before it is applied', async () => {
    let hasPushed = false;
    const { client, push, latest, container, root } = setup(operation => {
      if (operation.kind === 'query' && !hasPushed) {
        hasPushed = true;
        push(latest('a'), { event: 'A' }, true);
      }
    });
    let setPauseQuery: (pause: boolean) => void;
    let setPause: (pause: boolean) => void;

    const Events = () => {
      const [pause, _setPause] = React.useState(false);
      setPause = _setPause;
      const [state] = useSubscription(
        { query: EventSubscription, variables: { id: 'a' }, pause },
        accumulate
      );
      return <>{`${state.data}-${state.fetching}`}</>;
    };

    const Item = () => {
      const [pause, _setPause] = React.useState(true);
      setPauseQuery = _setPause;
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
    flushSync(() => setPauseQuery(false));
    flushSync(() => setPause(true));
    expect(hasPushed).toBe(true);

    await tick();
    expect(container.textContent).toBe('A-false');
  });

  it('starts one subscription when it is rapidly paused and unpaused', async () => {
    const { client, operations, container, root } = setup();
    let setPause: (pause: boolean) => void;

    const Events = () => {
      const [pause, _setPause] = React.useState(false);
      setPause = _setPause;
      const [state] = useSubscription({
        query: EventSubscription,
        variables: { id: 'a' },
        pause,
      });
      return <>{String(state.fetching)}</>;
    };

    root.render(
      <Provider value={client}>
        <Events />
      </Provider>
    );

    await tick();
    flushSync(() => setPause(true));
    flushSync(() => setPause(false));

    await tick();
    expect(operations.map(op => op.kind)).toEqual([
      'subscription',
      'teardown',
      'subscription',
    ]);
    expect(container.textContent).toBe('true');
  });

  it('does not update when a result is identical', async () => {
    const { client, push, latest, root } = setup();
    const states = new Set<unknown>();

    const Events = () => {
      const [state] = useSubscription({
        query: EventSubscription,
        variables: { id: 'a' },
      });
      states.add(state);
      return null;
    };

    root.render(
      <Provider value={client}>
        <Events />
      </Provider>
    );

    await tick();
    const data = { event: 'A' };
    for (let i = 0; i < 5; i++) {
      push(latest('a'), data, true);
      await tick();
    }

    // The initial state and the first result
    expect(states.size).toBe(2);
  });

  it('commits once when its variables change', async () => {
    const { client, container, root } = setup();
    let setId: (id: string) => void;
    let commits = 0;

    const Events = () => {
      const [id, _setId] = React.useState('a');
      setId = _setId;
      const [state] = useSubscription({
        query: EventSubscription,
        variables: { id },
      });
      React.useEffect(() => {
        commits++;
      });
      return <>{`${id}-${state.fetching}`}</>;
    };

    root.render(
      <Provider value={client}>
        <Events />
      </Provider>
    );

    await tick();
    expect(commits).toBe(1);
    flushSync(() => setId('b'));
    await tick();
    expect(container.textContent).toBe('b-true');
    expect(commits).toBe(2);
  });

  it('keeps its state when it is restarted while active', async () => {
    const { client, operations, root } = setup();
    const states = new Set<unknown>();
    let execute: () => void;

    const Events = () => {
      const [state, _execute] = useSubscription({
        query: EventSubscription,
        variables: { id: 'a' },
      });
      execute = _execute;
      states.add(state);
      return null;
    };

    root.render(
      <Provider value={client}>
        <Events />
      </Provider>
    );

    await tick();
    execute!();
    await tick();
    expect(operations.filter(op => op.kind === 'subscription').length).toBe(2);
    expect(states.size).toBe(1);
  });

  it('stays active when a prior source completes while it is restarted', async () => {
    const { client, push, latest, container, root } = setup();
    const commits: string[] = [];
    let execute: () => void;

    const Events = () => {
      const [state, _execute] = useSubscription(
        { query: EventSubscription, variables: { id: 'a' } },
        accumulate
      );
      execute = _execute;
      const text = `${state.data}-${state.fetching}`;
      React.useEffect(() => {
        commits.push(text);
      }, [text]);
      return <>{text}</>;
    };

    root.render(
      <Provider value={client}>
        <Events />
      </Provider>
    );

    await tick();
    execute!();
    push(latest('a'), { event: 'A' }, false);
    await tick();

    expect(container.textContent).toBe('A-true');
    expect(commits).toEqual(['undefined-true', 'A-true']);
  });

  it('is active when it is paused and unpaused after completing', async () => {
    const { client, push, latest, container, root } = setup();
    let setPause: (pause: boolean) => void;

    const Events = () => {
      const [pause, _setPause] = React.useState(false);
      setPause = _setPause;
      const [state] = useSubscription({
        query: EventSubscription,
        variables: { id: 'a' },
        pause,
      });
      return <>{String(state.fetching)}</>;
    };

    root.render(
      <Provider value={client}>
        <Events />
      </Provider>
    );

    await tick();
    push(latest('a'), { event: 'A' }, true);
    push(latest('a'), { event: 'B' }, false);
    flushSync(() => setPause(true));
    flushSync(() => setPause(false));

    await tick();
    expect(container.textContent).toBe('true');
  });

  // Pausing and unpausing starts a new source with the same inputs, so the two
  // can't be told apart by their inputs when React 18 rebases
  it.each([true, false])(
    'keeps the latest source when React rebases to a prior one (completes: %s)',
    async completes => {
      const { client, operations, push, latest, container, root } = setup();
      const commits: string[] = [];
      let setId: (id: string) => void;
      let setPause: (pause: boolean) => void;

      const Events = () => {
        const [id, _setId] = React.useState('a');
        const [pause, _setPause] = React.useState(false);
        setId = _setId;
        setPause = _setPause;
        const [state] = useSubscription(
          { query: EventSubscription, variables: { id }, pause },
          accumulate
        );
        const text = `${state.data}-${state.fetching}`;
        React.useEffect(() => {
          commits.push(text);
        });
        return <>{text}</>;
      };

      root.render(
        <Provider value={client}>
          <Events />
        </Provider>
      );

      await tick();
      push(latest('a'), { event: 'A' }, true);
      flushSync(() => setId('b'));
      push(latest('b'), { event: 'B' }, false);
      flushSync(() => setPause(true));
      // It's inactive while paused
      commits.length = 0;
      flushSync(() => setPause(false));
      if (completes) push(latest('b'), { event: 'C' }, false);

      await tick();
      expect(
        operations
          .filter(op => op.kind === 'subscription')
          .map(op => (op.variables as any).id)
      ).toEqual(['a', 'b', 'b']);
      expect(container.textContent).toBe(completes ? 'ABC-false' : 'AB-true');
      expect(commits).not.toContain('AB-false');
    }
  );

  it('stays paused when React rebases to a source that was executed before', async () => {
    const { client, operations, push, latest, container, root } = setup();
    let setPause: (pause: boolean) => void;
    let execute: () => void;

    const Events = () => {
      const [pause, _setPause] = React.useState(true);
      setPause = _setPause;
      const [state, _execute] = useSubscription(
        { query: EventSubscription, variables: { id: 'a' }, pause },
        accumulate
      );
      execute = _execute;
      return <>{`${state.data}-${state.fetching}`}</>;
    };

    root.render(
      <Provider value={client}>
        <Events />
      </Provider>
    );

    await tick();
    execute!();
    await tick();
    push(latest('a'), { event: 'A' }, false);
    flushSync(() => setPause(false));
    flushSync(() => setPause(true));

    await tick();
    expect(operations.filter(op => op.kind === 'subscription').length).toBe(2);
    expect(container.textContent).toBe('A-false');

    push(latest('a'), { event: 'B' }, true);
    await tick();
    expect(container.textContent).toBe('A-false');
  });

  it('may be paused with a context that changes on every render', async () => {
    const { client, operations, container, root } = setup();
    const activeContext = {};
    let setContext: (context: object | null) => void;

    const Events = () => {
      const [context, _setContext] = React.useState<object | null>(
        activeContext
      );
      setContext = _setContext;
      const [state] = useSubscription({
        query: EventSubscription,
        variables: { id: 'a' },
        pause: !context,
        context: context || {},
      });
      return <>{String(state.fetching)}</>;
    };

    root.render(
      <Provider value={client}>
        <Events />
      </Provider>
    );

    await tick();
    expect(container.textContent).toBe('true');
    flushSync(() => setContext(null));
    await tick();
    expect(container.textContent).toBe('false');
    flushSync(() => setContext(activeContext));
    await tick();
    expect(container.textContent).toBe('true');
    expect(operations.map(op => op.kind)).toEqual([
      'subscription',
      'teardown',
      'subscription',
    ]);
  });

  it('may render again when a mocked client always returns the same source', async () => {
    const { container, root } = setup();
    const client = { executeSubscription: () => never } as any;

    const Events = ({ count }: { count: number }) => {
      const [state] = useSubscription({
        query: EventSubscription,
        variables: { id: 'a' },
        context: {},
      });
      return <>{`${count}-${state.fetching}`}</>;
    };

    for (const count of [1, 2]) {
      root.render(
        <Provider value={client}>
          <Events count={count} />
        </Provider>
      );
      await tick();
      expect(container.textContent).toBe(`${count}-true`);
    }
  });
});
