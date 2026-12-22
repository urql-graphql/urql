// @vitest-environment jsdom

import { expect, it, describe, vi } from 'vitest';
import {
  type OperationResult,
  type OperationResultSource,
  createClient,
} from '@urql/core';
import { createSignal, flush } from 'solid-js';
import { makeSubject } from 'wonka';
import { createQuery } from './createQuery';
import { setup } from './test-utils';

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

const mockExecuteQuery = () => {
  const subject = makeSubject<Pick<OperationResult<any, any>, 'data'>>();
  const executeQuery = vi
    .spyOn(client, 'executeQuery')
    .mockImplementation(
      () => subject.source as OperationResultSource<OperationResult>
    );
  return { subject, executeQuery };
};

describe('createQuery', () => {
  it('should fetch when query is resumed', () => {
    const { subject, executeQuery } = mockExecuteQuery();
    const [{ state, setPause }, dispose] = setup(() => {
      const [pause, setPause] = createSignal<boolean>(true);
      const [state] = createQuery<{ test: boolean }, { variable: number }>({
        query: '{ test }',
        pause: pause,
      });
      return { state, setPause };
    });

    expect(state.fetching).toEqual(false);
    expect(executeQuery).not.toHaveBeenCalled();

    setPause(false);
    flush();
    expect(state.fetching).toEqual(true);
    expect(executeQuery).toHaveBeenCalledOnce();

    subject.next({ data: { test: true } });
    flush();
    expect(state.fetching).toEqual(false);
    expect(state.data).toStrictEqual({ test: true });

    dispose();
  });

  it('should override pause when execute via refetch', () => {
    const { subject, executeQuery } = mockExecuteQuery();
    const [[state, refetch], dispose] = setup(() =>
      createQuery<{ test: boolean }, { variable: number }>({
        query: '{ test }',
        pause: true,
      })
    );

    expect(state.fetching).toEqual(false);
    expect(executeQuery).not.toBeCalled();

    refetch();
    flush();
    expect(state.fetching).toEqual(true);
    expect(executeQuery).toHaveBeenCalledOnce();

    subject.next({ data: { test: true } });
    flush();
    expect(state.fetching).toEqual(false);
    expect(state.data).toStrictEqual({ test: true });

    dispose();
  });

  it('should pass the refetch context options to the client', () => {
    const { executeQuery } = mockExecuteQuery();
    const [[, refetch], dispose] = setup(() =>
      createQuery({ query: '{ test }', pause: true })
    );

    refetch({ requestPolicy: 'network-only' });
    flush();
    expect(executeQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ requestPolicy: 'network-only' })
    );

    dispose();
  });

  it('should trigger refetch on variables change', () => {
    const { subject, executeQuery } = mockExecuteQuery();
    const [{ state, setVariables }, dispose] = setup(() => {
      const [variables, setVariables] = createSignal({ variable: 1 });
      const [state] = createQuery<{ test: boolean }, { variable: number }>({
        query: '{ test }',
        variables: variables,
      });
      return { state, setVariables };
    });

    expect(state.fetching).toEqual(true);
    subject.next({ data: { test: true } });
    flush();
    expect(state.fetching).toEqual(false);
    expect(state.data).toEqual({ test: true });

    setVariables({ variable: 2 });
    flush();
    expect(state.fetching).toEqual(true);
    expect(executeQuery).toHaveBeenCalledTimes(2);
    expect(executeQuery).toHaveBeenLastCalledWith(
      expect.objectContaining({ variables: { variable: 2 } }),
      expect.anything()
    );

    subject.next({ data: { test: false } });
    flush();
    expect(state.fetching).toEqual(false);
    expect(state.data).toEqual({ test: false });

    dispose();
  });

  it('should receive data', () => {
    const { subject, executeQuery } = mockExecuteQuery();
    const [[state], dispose] = setup(() =>
      createQuery<{ test: boolean }, { variable: number }>({
        query: '{ test }',
      })
    );

    expect(state.fetching).toEqual(true);
    expect(state.data).toBeUndefined();

    subject.next({ data: { test: true } });
    flush();
    expect(state.fetching).toEqual(false);
    expect(state.data).toStrictEqual({ test: true });
    expect(executeQuery).toHaveBeenCalledTimes(1);

    dispose();
  });

  it('should keep the identity of unchanged data', () => {
    const { subject } = mockExecuteQuery();
    const [[state], dispose] = setup(() => createQuery({ query: '{ test }' }));

    subject.next({ data: { a: { id: 1, v: 1 }, b: { id: 2, v: 1 } } });
    flush();
    const a = state.data.a;

    subject.next({ data: { a: { id: 1, v: 1 }, b: { id: 2, v: 2 } } });
    flush();
    expect(state.data.a).toBe(a);
    expect(state.data.b.v).toBe(2);

    dispose();
  });

  it('should update arrays of data', () => {
    const { subject } = mockExecuteQuery();
    const [[state], dispose] = setup(() => createQuery({ query: '{ test }' }));

    subject.next({ data: { list: [{ id: 1 }, { id: 2 }] } });
    flush();
    subject.next({ data: { list: [{ id: 2 }] } });
    flush();
    expect(state.data).toEqual({ list: [{ id: 2 }] });

    dispose();
  });

  it('should replace data whose root identity changed', () => {
    const { subject } = mockExecuteQuery();
    const [[state], dispose] = setup(() => createQuery({ query: '{ test }' }));

    subject.next({ data: { id: 1, v: 1 } });
    flush();
    subject.next({ data: { id: 2, v: 2 } });
    flush();
    expect(state.data).toEqual({ id: 2, v: 2 });

    dispose();
  });

  it('should unsubscribe on teardown', () => {
    const { subject } = mockExecuteQuery();
    const [[state], dispose] = setup(() =>
      createQuery<{ test: boolean }, { variable: number }>({
        query: '{ test }',
      })
    );
    expect(state.fetching).toEqual(true);

    dispose();
    flush();
    expect(state.fetching).toEqual(false);

    subject.next({ data: { test: true } });
    flush();
    expect(state.data).toBeUndefined();
  });
});
