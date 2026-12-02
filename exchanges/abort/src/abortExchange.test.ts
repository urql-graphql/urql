import {
  pipe,
  map,
  filter,
  makeSubject,
  mergeMap,
  onEnd,
  subscribe,
  takeUntil,
  share,
  onPush,
  publish,
} from 'wonka';
import { vi, expect, it, describe, beforeEach, afterEach } from 'vitest';

import {
  gql,
  cacheExchange,
  createClient,
  createRequest,
  fetchExchange,
  subscriptionExchange,
  makeOperation,
  Client,
  Exchange,
  Operation,
  OperationResult,
} from '@urql/core';

import { cacheExchange as graphcacheExchange } from '@urql/exchange-graphcache';

import { abortExchange, isAbortedError } from './abortExchange';

const query = gql`
  {
    author {
      id
      name
    }
  }
`;

const subscription = gql`
  subscription {
    author {
      id
      name
    }
  }
`;

const data = {
  author: { __typename: 'Author', id: '123', name: 'Author' },
};

// The vitest setup removes the global `AbortController`, so we use a
// minimal implementation based on `EventTarget`
class TestAbortController {
  signal: AbortSignal;

  constructor() {
    this.signal = Object.assign(new EventTarget(), {
      aborted: false,
      reason: undefined,
    }) as any;
    vi.spyOn(this.signal, 'addEventListener');
    vi.spyOn(this.signal, 'removeEventListener');
  }

  abort(reason: unknown = new Error('Aborted by test')) {
    if (this.signal.aborted) return;
    Object.assign(this.signal, { aborted: true, reason });
    this.signal.dispatchEvent(new Event('abort'));
  }
}

const listenerCount = (signal: AbortSignal) =>
  vi.mocked(signal.addEventListener).mock.calls.length -
  vi.mocked(signal.removeEventListener).mock.calls.length;

let operations: Operation[];
let respond: (result: Omit<OperationResult, 'operation'>) => void;

/** A downstream exchange that records operations and only responds on demand */
const mockExchange: Exchange = () => {
  const { source, next } = makeSubject<Omit<OperationResult, 'operation'>>();
  respond = next;
  return ops$ => {
    const shared$ = pipe(ops$, share);
    return pipe(
      shared$,
      filter(operation => {
        operations.push(operation);
        return operation.kind !== 'teardown';
      }),
      mergeMap(operation =>
        pipe(
          source,
          map(result => ({ ...result, operation })),
          takeUntil(
            pipe(
              shared$,
              filter(op => op.kind === 'teardown' && op.key === operation.key)
            )
          )
        )
      )
    );
  };
};

/** A downstream exchange that records operations and responds to each on demand */
const makeTransport = () => {
  const forwarded: Operation[] = [];
  const { source, next } = makeSubject<OperationResult>();
  const exchange: Exchange = () => ops$ => {
    pipe(
      ops$,
      onPush(operation => {
        forwarded.push(operation);
      }),
      publish
    );
    return source;
  };
  const respond = (operation: Operation, result: any = data) =>
    next({ operation, data: result, hasNext: false, stale: false });
  return { exchange, forwarded, respond };
};

let client: Client;
beforeEach(() => {
  operations = [];
  client = createClient({
    url: 'http://0.0.0.0',
    exchanges: [abortExchange, mockExchange],
  });
  vi.spyOn(client, 'reexecuteOperation');
});

const kinds = () => operations.map(op => op.kind);

it('passes operations without a signal through unchanged', () => {
  const results: OperationResult[] = [];
  const { unsubscribe } = pipe(
    client.query(query, {}),
    subscribe(result => results.push(result))
  );

  expect(kinds()).toEqual(['query']);
  respond({ data, hasNext: false, stale: false } as any);
  expect(results).toHaveLength(1);
  expect(results[0].data).toEqual(data);
  expect(results[0].error).toBeUndefined();

  unsubscribe();
  expect(kinds()).toEqual(['query', 'teardown']);
  expect(client.reexecuteOperation).not.toHaveBeenCalled();
});

it('does not forward an operation whose signal is already aborted', () => {
  const controller = new TestAbortController();
  const reason = new Error('Already aborted');
  controller.abort(reason);

  const results: OperationResult[] = [];
  const onEndSpy = vi.fn();
  pipe(
    client.query(query, {}, { signal: controller.signal }),
    onEnd(onEndSpy),
    subscribe(result => results.push(result))
  );

  // The query never reaches the next exchange, only the teardown does
  expect(kinds()).not.toContain('query');
  expect(kinds()).toContain('teardown');

  expect(results).toHaveLength(1);
  expect(results[0].data).toBeUndefined();
  expect(isAbortedError(results[0].error)).toBe(true);
  expect(results[0].error!.networkError!.name).toBe('AbortError');
  expect((results[0].error!.networkError as any).cause).toBe(reason);
  expect(onEndSpy).toHaveBeenCalledTimes(1);

  expect(client.reexecuteOperation).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'teardown' })
  );
  expect(controller.signal.addEventListener).not.toHaveBeenCalled();
});

it('resolves toPromise() with an aborted error for an already aborted signal', async () => {
  const controller = new TestAbortController();
  controller.abort();

  const result = await client
    .query(query, {}, { signal: controller.signal })
    .toPromise();

  expect(isAbortedError(result.error)).toBe(true);
  expect(result.error!.message).toBe('[Network] The operation was aborted.');
  expect(kinds()).not.toContain('query');
});

it('tears the operation down and issues one error result when aborted in flight', () => {
  const controller = new TestAbortController();
  const results: OperationResult[] = [];
  const onEndSpy = vi.fn();

  pipe(
    client.query(query, {}, { signal: controller.signal }),
    onEnd(onEndSpy),
    subscribe(result => results.push(result))
  );

  expect(kinds()).toEqual(['query']);
  expect(listenerCount(controller.signal)).toBe(1);

  controller.abort();

  // The teardown passed through the whole pipeline to the next exchange.
  // (The Client sends another teardown once the result source has ended.)
  expect(kinds()[0]).toBe('query');
  expect(kinds().slice(1)).toContain('teardown');
  expect(kinds().slice(1)).not.toContain('query');
  expect(client.reexecuteOperation).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'teardown', key: operations[0].key })
  );

  expect(results).toHaveLength(1);
  expect(isAbortedError(results[0].error)).toBe(true);
  expect(results[0].operation.kind).toBe('query');
  expect(onEndSpy).toHaveBeenCalledTimes(1);
  expect(listenerCount(controller.signal)).toBe(0);

  // A late response from the next exchange is no longer delivered
  respond({ data, hasNext: false, stale: false } as any);
  expect(results).toHaveLength(1);
});

it('removes the listener once the operation has its final result', () => {
  const controller = new TestAbortController();
  const results: OperationResult[] = [];

  pipe(
    client.query(query, {}, { signal: controller.signal }),
    subscribe(result => results.push(result))
  );

  expect(listenerCount(controller.signal)).toBe(1);

  // A stale result means that more results are expected, so we keep listening
  respond({ data, hasNext: false, stale: true } as any);
  expect(listenerCount(controller.signal)).toBe(1);

  respond({ data, hasNext: false, stale: false } as any);
  expect(listenerCount(controller.signal)).toBe(0);

  // Aborting after completion does nothing
  controller.abort();
  expect(results).toHaveLength(2);
  expect(results.every(result => !result.error)).toBe(true);
  expect(kinds()).toEqual(['query']);
  expect(client.reexecuteOperation).not.toHaveBeenCalled();
});

it('keeps listening while incremental results are streaming', () => {
  const controller = new TestAbortController();
  const results: OperationResult[] = [];

  pipe(
    client.subscription(subscription, {}, { signal: controller.signal }),
    subscribe(result => results.push(result))
  );

  respond({ data, hasNext: true, stale: false } as any);
  expect(listenerCount(controller.signal)).toBe(1);

  controller.abort();
  expect(results).toHaveLength(2);
  expect(isAbortedError(results[1].error)).toBe(true);
  expect(kinds()[0]).toBe('subscription');
  expect(kinds().slice(1)).toContain('teardown');
  expect(listenerCount(controller.signal)).toBe(0);
});

it('removes the listener when the operation is torn down before aborting', async () => {
  const controller = new TestAbortController();
  const { unsubscribe } = pipe(
    client.query(query, {}, { signal: controller.signal }),
    subscribe(() => {
      /* noop */
    })
  );

  expect(listenerCount(controller.signal)).toBe(1);
  unsubscribe();
  expect(kinds()).toEqual(['query', 'teardown']);
  expect(listenerCount(controller.signal)).toBe(0);

  controller.abort();
  expect(kinds()).toEqual(['query', 'teardown']);
  expect(client.reexecuteOperation).not.toHaveBeenCalled();
});

it('uses the signal of the latest operation for a key', async () => {
  const first = new TestAbortController();
  const second = new TestAbortController();
  const results: OperationResult[] = [];

  pipe(
    client.query(query, {}, { signal: first.signal }),
    subscribe(result => results.push(result))
  );

  // A stale result keeps the first signal's listener, but allows the Client
  // to dispatch the operation again
  respond({ data, hasNext: false, stale: true } as any);
  expect(listenerCount(first.signal)).toBe(1);

  client.reexecuteOperation(
    makeOperation('query', operations[0], {
      ...operations[0].context,
      requestPolicy: 'network-only',
      signal: second.signal,
    })
  );

  await Promise.resolve();
  expect(kinds()).toEqual(['query', 'query']);
  expect(listenerCount(first.signal)).toBe(0);
  expect(listenerCount(second.signal)).toBe(1);

  // The replaced signal no longer cancels the operation
  first.abort();
  expect(results).toHaveLength(1);
  expect(results[0].error).toBeUndefined();

  second.abort();
  expect(results).toHaveLength(2);
  expect(isAbortedError(results[1].error)).toBe(true);
  expect(results[1].operation.context.signal).toBe(second.signal);
});

describe('mutations', () => {
  const mutation = gql`
    mutation {
      updateAuthor {
        id
      }
    }
  `;

  it('passes mutations through unchanged and never cancels them', async () => {
    const transport = makeTransport();
    client = createClient({
      url: 'http://0.0.0.0',
      exchanges: [abortExchange, transport.exchange],
    });
    vi.spyOn(client, 'reexecuteOperation');

    const first = new TestAbortController();
    const second = new TestAbortController();
    second.abort();

    const firstOperation = client.createRequestOperation(
      'mutation',
      createRequest(mutation, {}),
      { signal: first.signal }
    );
    const secondOperation = client.createRequestOperation(
      'mutation',
      createRequest(mutation, {}),
      { signal: second.signal }
    );
    expect(firstOperation.key).toBe(secondOperation.key);

    const firstResult = client
      .executeRequestOperation(firstOperation)
      .toPromise();
    const secondResult = client
      .executeRequestOperation(secondOperation)
      .toPromise();

    // Mutations are dispatched asynchronously by the Client
    await Promise.resolve();
    expect(transport.forwarded).toEqual([firstOperation, secondOperation]);

    first.abort();
    expect(transport.forwarded).toEqual([firstOperation, secondOperation]);
    expect(client.reexecuteOperation).not.toHaveBeenCalled();
    expect(first.signal.addEventListener).not.toHaveBeenCalled();

    transport.respond(secondOperation);
    transport.respond(firstOperation);
    expect((await firstResult).operation).toBe(firstOperation);
    expect((await firstResult).error).toBeUndefined();
    expect((await secondResult).operation).toBe(secondOperation);
    expect((await secondResult).error).toBeUndefined();
  });

  it("leaves Graphcache's optimistic updates to complete", async () => {
    const cartQuery = gql`
      {
        cart {
          id
          count
        }
      }
    `;
    const increment = gql`
      mutation {
        increment {
          id
          count
        }
      }
    `;
    const incrementLater = gql`
      mutation Later {
        increment {
          id
          count
        }
      }
    `;
    const cart = (count: number) => ({ __typename: 'Cart', id: '1', count });

    const transport = makeTransport();
    client = createClient({
      url: 'http://0.0.0.0',
      exchanges: [
        abortExchange,
        graphcacheExchange({
          optimistic: { increment: () => cart(2) },
        }),
        transport.exchange,
      ],
    });

    const seed = client.query(cartQuery, {}).toPromise();
    transport.respond(transport.forwarded[0], { cart: cart(1) });
    await seed;

    const controller = new TestAbortController();
    const done = client
      .mutation(increment, {}, { signal: controller.signal })
      .toPromise();
    await Promise.resolve();
    expect(client.readQuery(cartQuery, {})!.data.cart.count).toBe(2);

    controller.abort();
    const mutationOperation = transport.forwarded.find(
      op => op.kind === 'mutation'
    )!;
    transport.respond(mutationOperation, { increment: cart(3) });
    const result = await done;
    expect(result.error).toBeUndefined();
    expect(result.data.increment.count).toBe(3);
    expect(client.readQuery(cartQuery, {})!.data.cart.count).toBe(3);

    const later = client.mutation(incrementLater, {}).toPromise();
    await Promise.resolve();
    const laterOperation = transport.forwarded.filter(
      op => op.kind === 'mutation'
    )[1];
    transport.respond(laterOperation, { increment: cart(4) });
    expect((await later).data.increment.count).toBe(4);
  });
});

describe('restarting from the abort result', () => {
  const OriginalAbortController = globalThis.AbortController;
  const tick = () => new Promise(resolve => setTimeout(resolve));

  let calls: { signal: AbortSignal; respond: (value: string) => void }[];
  let fetch: ReturnType<typeof vi.fn>;

  const valueQuery = gql`
    {
      value
    }
  `;

  beforeEach(() => {
    // Allow `fetchExchange` to create its own `AbortController`
    globalThis.AbortController = TestAbortController as any;
    calls = [];
    fetch = vi.fn(
      (_url: string, options: RequestInit) =>
        new Promise<Response>(resolve => {
          calls.push({
            signal: options.signal!,
            respond: value =>
              resolve(
                new Response(JSON.stringify({ data: { value } }), {
                  headers: { 'content-type': 'application/json' },
                })
              ),
          });
        })
    );
  });

  afterEach(() => {
    globalThis.AbortController = OriginalAbortController;
  });

  it.each([
    ['cacheExchange', () => cacheExchange],
    ['Graphcache', () => graphcacheExchange({})],
  ])(
    'cancels the aborted request before a refetch from the abort result starts (%s)',
    async (_name, makeCache) => {
      client = createClient({
        url: 'http://0.0.0.0',
        fetch,
        exchanges: [abortExchange, makeCache(), fetchExchange],
      });

      const controller = new TestAbortController();
      const refetchResults: OperationResult[] = [];
      const refetchEnd = vi.fn();

      pipe(
        client.query(
          valueQuery,
          {},
          { signal: controller.signal, requestPolicy: 'network-only' }
        ),
        subscribe(result => {
          if (isAbortedError(result.error)) {
            pipe(
              client.query(valueQuery, {}, { requestPolicy: 'network-only' }),
              onEnd(refetchEnd),
              subscribe(result => refetchResults.push(result))
            );
          }
        })
      );

      await tick();
      expect(calls).toHaveLength(1);
      controller.abort();
      await tick();

      // The aborted request was cancelled, and the refetch is still running
      expect(calls).toHaveLength(2);
      expect(calls[0].signal.aborted).toBe(true);
      expect(calls[1].signal.aborted).toBe(false);

      calls[1].respond('refetched');
      // A response to the cancelled request is ignored
      calls[0].respond('aborted');
      await tick();

      expect(refetchEnd).not.toHaveBeenCalled();
      expect(refetchResults.map(result => result.data)).toEqual([
        { value: 'refetched' },
      ]);
      expect(
        client.readQuery(valueQuery, {}, { requestPolicy: 'cache-only' })!.data
      ).toEqual({ value: 'refetched' });
    }
  );

  it.each([
    ['cacheExchange', () => cacheExchange],
    ['Graphcache', () => graphcacheExchange({})],
  ])(
    'keeps a refetch alive when a nested abort restarts the query (%s)',
    async (_name, makeCache) => {
      client = createClient({
        url: 'http://0.0.0.0',
        fetch,
        exchanges: [abortExchange, makeCache(), fetchExchange],
      });

      const first = new TestAbortController();
      const second = new TestAbortController();
      const refetchResults: OperationResult[] = [];
      const refetchEnd = vi.fn();

      pipe(
        client.query(
          valueQuery,
          {},
          { signal: first.signal, requestPolicy: 'network-only' }
        ),
        subscribe(result => {
          if (!isAbortedError(result.error) || result.stale) return;
          if (result.operation.context.signal === first.signal) {
            // Restarts the query, and aborts it again while it's forwarded
            client
              .query(
                valueQuery,
                {},
                {
                  signal: second.signal,
                  requestPolicy: 'network-only',
                  fetchOptions: () => {
                    second.abort();
                    return {};
                  },
                }
              )
              .subscribe(() => {});
          } else if (result.operation.context.signal === second.signal) {
            pipe(
              client.query(valueQuery, {}, { requestPolicy: 'network-only' }),
              onEnd(refetchEnd),
              subscribe(result => refetchResults.push(result))
            );
          }
        })
      );

      await tick();
      expect(calls).toHaveLength(1);
      first.abort();
      await tick();

      expect(calls).toHaveLength(2);
      expect(calls[0].signal.aborted).toBe(true);
      expect(calls[1].signal.aborted).toBe(false);
      expect(refetchEnd).not.toHaveBeenCalled();

      calls[1].respond('refetched');
      await tick();
      expect(refetchResults.map(result => result.data)).toEqual([
        { value: 'refetched' },
      ]);
    }
  );
});

describe('with the fetchExchange', () => {
  let fetch: ReturnType<typeof vi.fn>;
  const OriginalAbortController = globalThis.AbortController;

  beforeEach(() => {
    // Allow `fetchExchange` to create its own `AbortController`
    globalThis.AbortController = TestAbortController as any;
    fetch = vi.fn(() => new Promise<Response>(() => {}));
    client = createClient({
      url: 'http://0.0.0.0',
      fetch,
      exchanges: [abortExchange, fetchExchange],
    });
  });

  afterEach(() => {
    globalThis.AbortController = OriginalAbortController;
  });

  it("aborts the fetchExchange's request through a teardown", async () => {
    const controller = new TestAbortController();
    const fetchOptions = vi.fn(() => ({ headers: { 'x-test': '1' } }));
    const results: OperationResult[] = [];

    pipe(
      client.query(query, {}, { signal: controller.signal, fetchOptions }),
      subscribe(result => results.push(result))
    );

    // `fetch` is called asynchronously
    await new Promise(resolve => setTimeout(resolve));
    expect(fetch).toHaveBeenCalledTimes(1);
    const fetchSignal: AbortSignal = fetch.mock.calls[0][1].signal;
    expect(fetchSignal).not.toBe(controller.signal);
    expect(fetchSignal.aborted).toBe(false);

    controller.abort();

    expect(fetchSignal.aborted).toBe(true);
    expect(results).toHaveLength(1);
    expect(isAbortedError(results[0].error)).toBe(true);
    // The exchange never calls a `fetchOptions` factory itself
    expect(fetchOptions).toHaveBeenCalledTimes(1);
  });

  it('never calls fetch when the signal is aborted while the request is set up', async () => {
    const controller = new TestAbortController();
    const fetchOptions = vi.fn(() => {
      controller.abort();
      return {};
    });

    const result = await client
      .query(query, {}, { signal: controller.signal, fetchOptions })
      .toPromise();

    await new Promise(resolve => setTimeout(resolve));
    expect(fetchOptions).toHaveBeenCalledTimes(1);
    expect(isAbortedError(result.error)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never calls fetch for an already aborted signal', async () => {
    const controller = new TestAbortController();
    controller.abort();

    const result = await client
      .query(query, {}, { signal: controller.signal })
      .toPromise();

    await new Promise(resolve => setTimeout(resolve));
    expect(isAbortedError(result.error)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });
});

it('unsubscribes a subscription whose first value aborts it synchronously', async () => {
  const unsubscribe = vi.fn();
  client = createClient({
    url: 'http://0.0.0.0',
    exchanges: [
      abortExchange,
      subscriptionExchange({
        forwardSubscription: () => ({
          subscribe(observer) {
            observer.next({ data });
            return { unsubscribe };
          },
        }),
      }),
    ],
  });

  const controller = new TestAbortController();
  const results: OperationResult[] = [];
  const onEndSpy = vi.fn();
  pipe(
    client.subscription(subscription, {}, { signal: controller.signal }),
    onEnd(onEndSpy),
    subscribe(result => {
      results.push(result);
      if (result.data) controller.abort();
    })
  );

  await new Promise(resolve => setTimeout(resolve));
  expect(results).toHaveLength(2);
  expect(isAbortedError(results[1].error)).toBe(true);
  expect(onEndSpy).toHaveBeenCalledTimes(1);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});
