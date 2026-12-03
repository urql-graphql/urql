import { filter, map, pipe, subscribe } from 'wonka';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Exchange } from '@urql/core';
import { cacheExchange, CombinedError, createClient, gql } from '@urql/core';

import { retryExchange } from './retryExchange';

const query = gql`
  {
    author {
      id
    }
  }
`;

const networkError = new Error('Network failed');
const graphQLErrors = ['GraphQL failed'];
const networkFailure = new CombinedError({ networkError });
const graphQLFailure = new CombinedError({ graphQLErrors });
const combinedFailure = new CombinedError({ networkError, graphQLErrors });

const networkOptions = {
  initialDelayMs: 10,
  maxNumberAttempts: 3,
  randomDelay: false,
};
const retryNetwork = () =>
  retryExchange({ ...networkOptions, retryIf: error => !!error.networkError });
const retryGraphQL = () =>
  retryExchange({
    initialDelayMs: 20,
    maxNumberAttempts: 2,
    randomDelay: false,
    retryIf: error => error.graphQLErrors.length > 0,
  });
const retryEither = () =>
  retryExchange({
    ...networkOptions,
    retryIf: error => !!error.networkError || error.graphQLErrors.length > 0,
  });

const fastRetryOptions = { ...networkOptions, initialDelayMs: 1 };

const loadRetryExchangeCopy = async () => {
  // Re-evaluate the module so the copy has separate retry maps.
  vi.resetModules();
  const copy =
    await vi.importActual<typeof import('./retryExchange')>('./retryExchange');
  expect(copy.retryExchange).not.toBe(retryExchange);
  return copy.retryExchange;
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it.each([
  {
    name: 'network retries before GraphQL retries',
    exchanges: [retryNetwork, retryGraphQL],
    errors: [networkFailure],
    attempts: [0, 10, 30],
  },
  {
    name: 'GraphQL retries before network retries',
    exchanges: [retryGraphQL, retryNetwork],
    errors: [networkFailure],
    attempts: [0, 10, 30],
  },
  {
    name: 'GraphQL errors with the GraphQL exchange first',
    exchanges: [retryGraphQL, retryNetwork],
    errors: [graphQLFailure],
    attempts: [0, 20],
  },
  {
    name: 'both predicates matching',
    exchanges: [retryNetwork, retryGraphQL],
    errors: [combinedFailure],
    attempts: [0, 20, 30, 50],
  },
  {
    name: 'an outer predicate that stops matching',
    exchanges: [retryNetwork, retryGraphQL],
    errors: [combinedFailure, combinedFailure, graphQLFailure],
    attempts: [0, 20, 30],
  },
  {
    name: 'a single exchange with a combined predicate',
    exchanges: [retryEither],
    errors: [networkFailure],
    attempts: [0, 10, 30],
    retryCount: 2,
  },
  {
    name: 'overlapping predicates in two copies',
    exchanges: [
      retryNetwork,
      async () =>
        (await loadRetryExchangeCopy())({
          ...fastRetryOptions,
          maxNumberAttempts: 2,
          retryIf: error => !!error.networkError,
        }),
    ],
    errors: [networkFailure],
    attempts: [0, 1, 21],
    retryCount: 2,
  },
  {
    name: 'alternating errors in three exchanges',
    exchanges: [
      () => retryExchange(fastRetryOptions),
      () =>
        retryExchange({
          ...fastRetryOptions,
          maxNumberAttempts: 2,
          retryIf: error => error.graphQLErrors.length > 0,
        }),
      () => retryExchange({ ...fastRetryOptions, retryIf: () => true }),
    ],
    errors: [graphQLFailure, networkFailure],
    attempts: [0, 1, 3, 4, 5, 6, 8, 9],
  },
  {
    name: 'mixed errors in two copies',
    exchanges: [
      async () =>
        (await loadRetryExchangeCopy())({
          ...fastRetryOptions,
          retryIf: error => error.graphQLErrors.length > 0,
        }),
      () => retryExchange({ ...fastRetryOptions, maxNumberAttempts: 2 }),
    ],
    errors: [combinedFailure, combinedFailure, graphQLFailure],
    attempts: [0, 1, 3, 4, 6],
    retryCount: 2,
  },
])('restores exhausted retry budgets for $name', async setup => {
  const exchanges = await Promise.all(
    setup.exchanges.map(factory => factory())
  );
  const start = Date.now();
  const attempts: number[] = [];
  const terminal: Exchange = () => operations$ =>
    pipe(
      operations$,
      filter(operation => operation.kind === 'query'),
      map(operation => {
        const error = setup.errors[attempts.length % setup.errors.length];
        attempts.push(Date.now() - start);
        return {
          operation,
          error,
          stale: false,
          hasNext: false,
        };
      })
    );

  const client = createClient({
    url: 'http://localhost/graphql',
    exchanges: [...exchanges, terminal],
  });
  const result = vi.fn();
  const subscription = pipe(
    client.query(query, {}),
    filter(value => !value.stale),
    subscribe(result)
  );
  const finalError =
    setup.errors[(setup.attempts.length - 1) % setup.errors.length];
  try {
    vi.advanceTimersByTime(100);
    expect(attempts).toHaveLength(setup.attempts.length);
    expect(attempts).toEqual(setup.attempts);
    expect(result).toHaveBeenCalledTimes(1);
    expect(result).toHaveBeenCalledWith(
      expect.objectContaining({ error: finalError })
    );

    const failedOperation = result.mock.calls[0][0].operation;
    attempts.length = 0;
    client.reexecuteOperation(failedOperation);
    await vi.advanceTimersByTimeAsync(100);

    expect(attempts).toEqual(setup.attempts.map(attempt => attempt + 100));
    expect(result).toHaveBeenCalledTimes(2);
    expect(result).toHaveBeenLastCalledWith(
      expect.objectContaining({ error: finalError, stale: false })
    );
    if (setup.retryCount !== undefined) {
      expect(failedOperation.context.retry.count).toBe(setup.retryCount);
      expect(result.mock.calls[1][0].operation.context.retry.count).toBe(
        setup.retryCount
      );
    }
  } finally {
    subscription.unsubscribe();
  }
});

it('restores the retry budget when cache invalidation reexecutes a query', async () => {
  const data = { author: { id: '1', __typename: 'Author' } };
  const queryRequest = vi.fn();
  const terminal: Exchange = () => operations$ =>
    pipe(
      operations$,
      filter(operation => operation.kind !== 'teardown'),
      map(operation => {
        if (operation.kind === 'query') queryRequest();
        return {
          operation,
          data,
          error: operation.kind === 'query' ? networkFailure : undefined,
          stale: false,
          hasNext: false,
        };
      })
    );
  const client = createClient({
    url: 'http://localhost/graphql',
    exchanges: [cacheExchange, retryNetwork(), terminal],
  });
  const result = vi.fn();
  const subscription = pipe(
    client.query(query, {}),
    filter(value => !value.stale),
    subscribe(result)
  );
  const mutation = gql`
    mutation {
      author {
        id
      }
    }
  `;

  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(queryRequest).toHaveBeenCalledTimes(3);
    expect(result).toHaveBeenCalledTimes(1);

    await client.mutation(mutation, {}).toPromise();
    await vi.advanceTimersByTimeAsync(100);

    expect(queryRequest).toHaveBeenCalledTimes(6);
    expect(result).toHaveBeenCalledTimes(2);
    expect(result).toHaveBeenLastCalledWith(
      expect.objectContaining({ error: networkFailure, data })
    );
  } finally {
    subscription.unsubscribe();
  }
});
