// @vitest-environment jsdom

import {
  type OperationResult,
  type OperationResultSource,
  createClient,
  createRequest,
  gql,
} from '@urql/core';
import { expect, it, describe, vi } from 'vitest';
import { makeSubject } from 'wonka';
import { createSignal, flush } from 'solid-js';
import { createSubscription } from './createSubscription';
import { setup } from './test-utils';

const QUERY = gql`
  subscription {
    value
  }
`;

const client = createClient({
  url: '/graphql',
  exchanges: [],
  suspense: false,
});

vi.mock('./context', () => {
  const useClient = () => {
    return client!;
  };

  return { useClient };
});

const mockExecuteSubscription = () => {
  const subject =
    makeSubject<Pick<OperationResult<{ value: number }, any>, 'data'>>();
  const executeSubscription = vi
    .spyOn(client, 'executeSubscription')
    .mockImplementation(
      () => subject.source as OperationResultSource<OperationResult>
    );
  return { subject, executeSubscription };
};

describe('createSubscription', () => {
  it('should receive data', () => {
    const { subject, executeSubscription } = mockExecuteSubscription();
    const request = createRequest(QUERY, undefined);
    const operation = client.createRequestOperation('subscription', request);

    const [[state], dispose] = setup(() =>
      createSubscription<
        { value: number },
        { value: number },
        { variable: number }
      >({ query: QUERY })
    );

    expect(state).toMatchObject({
      data: undefined,
      stale: false,
      operation: operation,
      error: undefined,
      extensions: undefined,
      fetching: true,
    });
    expect(executeSubscription).toHaveBeenCalledOnce();
    expect(executeSubscription).toBeCalledWith(
      {
        key: expect.any(Number),
        query: expect.any(Object),
        variables: {},
      },
      undefined
    );

    subject.next({ data: { value: 0 } });
    flush();
    expect(state.data).toEqual({ value: 0 });

    subject.next({ data: { value: 1 } });
    flush();
    expect(state.data).toEqual({ value: 1 });
    expect(state.fetching).toEqual(true);

    subject.complete();
    flush();
    expect(state.fetching).toEqual(false);
    expect(state.data).toEqual({ value: 1 });

    dispose();
  });

  it('should call handler', () => {
    const handler = vi.fn();
    const { subject } = mockExecuteSubscription();
    const [[state], dispose] = setup(() =>
      createSubscription<
        { value: number },
        { value: number },
        { variable: number }
      >({ query: QUERY }, handler)
    );

    expect(state.fetching).toEqual(true);
    subject.next({ data: { value: 0 } });
    flush();
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toBeCalledWith(undefined, { value: 0 });

    dispose();
  });

  it('should unsubscribe on teardown', () => {
    const { subject } = mockExecuteSubscription();
    const [[state], dispose] = setup(() =>
      createSubscription<{ value: number }, { variable: number }>({
        query: QUERY,
      })
    );
    expect(state.fetching).toEqual(true);

    dispose();
    flush();
    expect(state.fetching).toEqual(false);

    subject.next({ data: { value: 1 } });
    flush();
    expect(state.data).toBeUndefined();
  });

  it('should skip executing query when paused', () => {
    const { subject, executeSubscription } = mockExecuteSubscription();
    const [{ state, setPause }, dispose] = setup(() => {
      const [pause, setPause] = createSignal<boolean>(true);
      const [state] = createSubscription<
        { value: number },
        { value: number },
        { variable: number }
      >({ query: QUERY, pause: pause });
      return { state, setPause };
    });

    expect(state.fetching).toBe(false);
    expect(executeSubscription).not.toBeCalled();

    setPause(false);
    flush();
    expect(state.fetching).toBe(true);
    expect(state.data).toBeUndefined();

    subject.next({ data: { value: 1 } });
    flush();
    expect(state.data).toStrictEqual({ value: 1 });

    dispose();
  });

  it('should override pause when execute executeSubscription', () => {
    const { subject, executeSubscription } = mockExecuteSubscription();
    const [[state, execute], dispose] = setup(() =>
      createSubscription<
        { value: number },
        { value: number },
        { variable: number }
      >({ query: QUERY, pause: true })
    );

    expect(state.fetching).toEqual(false);
    expect(executeSubscription).not.toBeCalled();

    execute();
    flush();
    expect(state.fetching).toEqual(true);
    expect(executeSubscription).toHaveBeenCalledOnce();

    subject.next({ data: { value: 1 } });
    flush();
    expect(state.data).toStrictEqual({ value: 1 });

    dispose();
  });

  it('should aggregate results', () => {
    const { subject } = mockExecuteSubscription();
    const [[state], dispose] = setup(() =>
      createSubscription<
        { value: number },
        { merged: number },
        { variable: number }
      >({ query: QUERY }, (prev, next) => ({
        merged: (prev ? prev.merged : 0) + next.value,
      }))
    );

    expect(state.fetching).toEqual(true);
    subject.next({ data: { value: 1 } });
    flush();
    expect(state.data).toEqual({ merged: 1 });

    subject.next({ data: { value: 2 } });
    flush();
    expect(state.data).toEqual({ merged: 3 });

    dispose();
  });

  it('should aggregate results pushed before a flush', () => {
    const { subject } = mockExecuteSubscription();
    const [[state], dispose] = setup(() =>
      createSubscription<{ value: number }, number[], { variable: number }>(
        { query: QUERY },
        (prev = [], next) => [...prev, next.value]
      )
    );

    subject.next({ data: { value: 1 } });
    subject.next({ data: { value: 2 } });
    flush();
    expect(state.data).toEqual([1, 2]);

    dispose();
  });
});
