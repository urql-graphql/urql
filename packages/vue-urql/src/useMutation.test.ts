import { OperationResult, OperationResultSource } from '@urql/core';
import { readonly } from 'vue';
import { vi, expect, it, beforeEach, describe } from 'vitest';

vi.mock('./useClient.ts', async () => {
  const { ref } = await vi.importActual<typeof import('vue')>('vue');
  return {
    __esModule: true,
    ...((await vi.importActual('./useClient.ts')) as object),
    useClient: () => ref(client),
  };
});

import { makeSubject } from 'wonka';
import { createClient, gql } from '@urql/core';
import { useMutation } from './useMutation';

const client = createClient({ url: '/graphql', exchanges: [] });

beforeEach(() => {
  vi.resetAllMocks();
});

describe('useMutation', () => {
  it('provides an execute method that resolves a promise', async () => {
    const subject = makeSubject<any>();
    const clientMutation = vi
      .spyOn(client, 'executeMutation')
      .mockImplementation(
        () => subject.source as OperationResultSource<OperationResult>
      );

    const mutation = useMutation(gql`
      mutation {
        test
      }
    `);

    expect(readonly(mutation)).toMatchObject({
      data: undefined,
      stale: false,
      fetching: false,
      error: undefined,
      extensions: undefined,
      operation: undefined,
      executeMutation: expect.any(Function),
    });

    const promise = mutation.executeMutation({ test: true });

    expect(mutation.fetching.value).toBe(true);
    expect(mutation.stale.value).toBe(false);
    expect(mutation.error.value).toBe(undefined);

    expect(clientMutation).toHaveBeenCalledTimes(1);

    subject.next({ data: { test: true }, stale: false });

    await promise;
    expect(mutation.fetching.value).toBe(false);
    expect(mutation.stale.value).toBe(false);
    expect(mutation.error.value).toBe(undefined);
    expect(mutation.data.value).toHaveProperty('test', true);
  });

  describe('on overlapping executions', () => {
    const result = (data: any, hasNext = false) => ({ data, hasNext });

    const executeTwice = () => {
      const first = makeSubject<any>();
      const second = makeSubject<any>();
      vi.spyOn(client, 'executeMutation')
        .mockReturnValueOnce(first.source as OperationResultSource<any>)
        .mockReturnValueOnce(second.source as OperationResultSource<any>);
      const mutation = useMutation(gql`
        mutation {
          test
        }
      `);
      const promises = [
        mutation.executeMutation({ id: 1 }),
        mutation.executeMutation({ id: 2 }),
      ];
      return { first, second, promises, state: readonly(mutation) };
    };

    it('keeps fetching until the last execution has a result', () => {
      const { first, second, state } = executeTwice();

      first.next(result(1));
      expect(state).toMatchObject({ fetching: true, data: undefined });

      second.next(result(2));
      expect(state).toMatchObject({ fetching: false, data: 2 });
    });

    it('ignores results of prior executions that arrive last', async () => {
      const { first, second, promises, state } = executeTwice();

      second.next(result(2));
      first.next(result('partial', true));
      expect(state).toMatchObject({ fetching: false, data: 2 });
      first.next(result(1));
      expect(state).toMatchObject({ fetching: false, data: 2 });

      // The promises still resolve to the result of their own execution
      expect(await Promise.all(promises)).toMatchObject([
        { data: 1 },
        { data: 2 },
      ]);
    });
  });
});
