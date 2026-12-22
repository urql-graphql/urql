import { OperationResult, OperationResultSource } from '@urql/core';
import { readonly, watch } from 'vue';
import { vi, expect, it, beforeEach, describe } from 'vitest';

vi.mock('./useClient.ts', async () => {
  const { ref } = await vi.importActual<typeof import('vue')>('vue');
  return {
    __esModule: true,
    ...((await vi.importActual('./useClient.ts')) as object),
    useClient: () => ref(client),
  };
});

import { fromValue, makeSubject } from 'wonka';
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

    it('updates with the prior execution when the last one fails to start', () => {
      const first = makeSubject<any>();
      vi.spyOn(client, 'executeMutation').mockReturnValueOnce(
        first.source as OperationResultSource<any>
      );
      const mutation = useMutation('mutation { test }');
      const state = readonly(mutation);
      mutation.executeMutation({ id: 1 });
      // BigInts can't be serialized
      expect(() => mutation.executeMutation({ id: BigInt(2) })).toThrow();
      expect(state).toMatchObject({ fetching: true, data: undefined });

      first.next(result(1));
      expect(state).toMatchObject({ fetching: false, data: 1 });
    });

    it.each(['data', 'stale', 'fetching', 'error', 'operation', 'extensions'])(
      'keeps the state of a mutation that a synchronous watcher on `%s` executes',
      key => {
        const makeResult = (id: number, hasNext: boolean) => ({
          data: id,
          stale: hasNext,
          error: `error ${id}`,
          operation: `operation ${id}`,
          extensions: { id },
          hasNext,
        });

        const first = makeSubject<any>();
        vi.spyOn(client, 'executeMutation')
          .mockReturnValueOnce(first.source as OperationResultSource<any>)
          .mockReturnValueOnce(
            fromValue(makeResult(2, false)) as OperationResultSource<any>
          );
        const mutation = useMutation('mutation { test }');
        mutation.executeMutation({ id: 1 });

        const stop = watch(
          mutation[key as 'data'],
          () => {
            stop();
            mutation.executeMutation({ id: 2 });
          },
          { flush: 'sync' }
        );

        first.next(makeResult(1, true));
        expect(client.executeMutation).toHaveBeenCalledTimes(2);
        expect(readonly(mutation)).toMatchObject({
          ...makeResult(2, false),
          fetching: false,
        });
      }
    );

    it('keeps fetching when a synchronous watcher executes a mutation', () => {
      const first = makeSubject<any>();
      const second = makeSubject<any>();
      vi.spyOn(client, 'executeMutation')
        .mockReturnValueOnce(first.source as OperationResultSource<any>)
        .mockReturnValueOnce(second.source as OperationResultSource<any>);
      const mutation = useMutation('mutation { test }');
      mutation.executeMutation({ id: 1 });

      const stop = watch(
        mutation.data,
        () => {
          stop();
          mutation.executeMutation({ id: 2 });
        },
        { flush: 'sync' }
      );

      first.next(result(1));
      expect(mutation.fetching.value).toBe(true);
      second.next(result(2));
      expect(readonly(mutation)).toMatchObject({ fetching: false, data: 2 });
    });
  });
});
