// @vitest-environment jsdom

import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { makeSubject, pipe, subscribe } from 'wonka';
import { GraphQLError } from 'graphql';

import {
  gql,
  Client,
  Exchange,
  Operation,
  OperationResult,
  makeErrorResult,
  makeOperation,
  makeResult,
} from '@urql/core';

import { Provider } from '../context';
import { useQuery } from './useQuery';

const query = gql`
  {
    ok
  }
`;

afterEach(() => {
  cleanup();
});

it.each([false, true])(
  'keeps the last error when the query is torn down after it (suspense: %s)',
  async suspense => {
    const operations: Operation[] = [];
    const results = makeSubject<OperationResult>();
    let failing = false;

    // Issues an error result and then tears the query down, like a cancellation
    const fail = (operation: Operation) => {
      results.next(makeErrorResult(operation, new Error('Cancelled')));
      client.reexecuteOperation(makeOperation('teardown', operation));
    };

    const network: Exchange = () => ops$ => {
      pipe(
        ops$,
        subscribe(operation => {
          if (operation.kind === 'query') {
            operations.push(operation);
            if (failing) fail(operation);
          }
        })
      );
      return results.source;
    };

    const client = new Client({
      url: 'http://localhost:3000/graphql',
      suspense,
      exchanges: [network],
    });

    const Consumer = () => {
      const [result] = useQuery({ query });
      return (
        <p>
          {result.error
            ? result.error.message
            : result.fetching
              ? 'fetching'
              : 'idle'}
        </p>
      );
    };

    render(
      <Provider value={client}>
        <React.Suspense fallback={<p>loading</p>}>
          <Consumer />
        </React.Suspense>
      </Provider>
    );

    expect(screen.getByText(suspense ? 'loading' : 'fetching')).toBeTruthy();

    await act(async () => {
      failing = true;
      fail(operations[operations.length - 1]);
    });

    expect(screen.getByText('[Network] Cancelled')).toBeTruthy();
  }
);

it('keeps partial data with its error when the query is torn down after it', async () => {
  const operations: Operation[] = [];
  const results = makeSubject<OperationResult>();

  const network: Exchange = () => ops$ => {
    pipe(
      ops$,
      subscribe(operation => {
        if (operation.kind === 'query') operations.push(operation);
      })
    );
    return results.source;
  };

  const client = new Client({
    url: 'http://localhost:3000/graphql',
    exchanges: [network],
  });

  const Consumer = () => {
    const [result] = useQuery({ query });
    return (
      <p>
        {result.fetching ? 'fetching' : 'done'}/
        {result.error ? result.error.message : 'none'}/
        {result.data ? String(result.data.ok) : '-'}
      </p>
    );
  };

  render(
    <Provider value={client}>
      <Consumer />
    </Provider>
  );

  expect(screen.getByText('fetching/none/-')).toBeTruthy();

  await act(async () => {
    const operation = operations[operations.length - 1];
    results.next(
      makeResult(operation, {
        data: { ok: 'partial' },
        errors: [new GraphQLError('Partial failure')],
      })
    );
    client.reexecuteOperation(makeOperation('teardown', operation));
  });

  expect(
    screen.getByText('done/[GraphQL] Partial failure/partial')
  ).toBeTruthy();
});
