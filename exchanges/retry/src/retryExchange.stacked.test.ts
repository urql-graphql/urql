import { filter, map, pipe, subscribe } from 'wonka';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Exchange } from '@urql/core';
import { CombinedError, createClient, gql } from '@urql/core';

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
    error: networkFailure,
    attempts: [0, 10, 30],
  },
  {
    name: 'GraphQL retries before network retries',
    exchanges: [retryGraphQL, retryNetwork],
    error: networkFailure,
    attempts: [0, 10, 30],
  },
  {
    name: 'GraphQL errors with the GraphQL exchange first',
    exchanges: [retryGraphQL, retryNetwork],
    error: graphQLFailure,
    attempts: [0, 20],
  },
  {
    name: 'both predicates matching',
    exchanges: [retryNetwork, retryGraphQL],
    error: combinedFailure,
    attempts: [0, 20, 30, 50],
  },
  {
    name: 'a single exchange with a combined predicate',
    exchanges: [retryEither],
    error: networkFailure,
    attempts: [0, 10, 30],
  },
])('respects the retry limits and delays for $name', setup => {
  const start = Date.now();
  const attempts: number[] = [];
  const terminal: Exchange = () => operations$ =>
    pipe(
      operations$,
      filter(operation => operation.kind === 'query'),
      map(operation => {
        attempts.push(Date.now() - start);
        return {
          operation,
          error: setup.error,
          stale: false,
          hasNext: false,
        };
      })
    );

  const client = createClient({
    url: 'http://localhost/graphql',
    exchanges: [
      ...setup.exchanges.map(createExchange => createExchange()),
      terminal,
    ],
  });
  const result = vi.fn();
  const subscription = pipe(client.query(query, {}), subscribe(result));
  vi.advanceTimersByTime(100);
  subscription.unsubscribe();

  expect(attempts).toEqual(setup.attempts);
  expect(result).toHaveBeenCalledTimes(1);
  expect(result).toHaveBeenCalledWith(
    expect.objectContaining({ error: setup.error })
  );
});
