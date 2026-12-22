import { OperationResult, OperationResultSource } from '@urql/core';
import { nextTick, reactive, readonly, ref, watch, watchEffect } from 'vue';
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
import { createClient, createRequest, gql } from '@urql/core';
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

    it('updates with the prior execution when starting the last one throws', async () => {
      const first = makeSubject<any>();
      vi.spyOn(client, 'executeMutation')
        .mockReturnValueOnce(first.source as OperationResultSource<any>)
        .mockReturnValueOnce((() => {
          throw new Error('test');
        }) as any);
      const mutation = useMutation('mutation { test }');
      const state = readonly(mutation);
      mutation.executeMutation({ id: 1 });
      await expect(mutation.executeMutation({ id: 2 })).rejects.toThrow('test');
      expect(state).toMatchObject({ fetching: true, data: undefined });

      first.next(result(1));
      expect(state).toMatchObject({ fetching: false, data: 1 });
    });

    it('applies the whole result when a synchronous watcher executes a mutation', async () => {
      const first = makeSubject<any>();
      vi.spyOn(client, 'executeMutation')
        .mockReturnValueOnce(
          fromValue({
            error: 'error 0',
            operation: 'operation 0',
            hasNext: false,
          }) as OperationResultSource<any>
        )
        .mockReturnValueOnce(first.source as OperationResultSource<any>)
        .mockReturnValueOnce(
          makeSubject<any>().source as OperationResultSource<any>
        );
      const mutation = useMutation('mutation { test }');
      await mutation.executeMutation({ id: 0 });
      mutation.executeMutation({ id: 1 });

      const stop = watch(
        mutation.data,
        () => {
          stop();
          mutation.executeMutation({ id: 2 });
        },
        { flush: 'sync' }
      );

      first.next({ data: 1, operation: 'operation 1', hasNext: false });
      expect(readonly(mutation)).toMatchObject({
        fetching: true,
        data: 1,
        error: undefined,
        operation: 'operation 1',
      });
    });

    it('keeps a prior result that arrives while starting the last one throws', async () => {
      const first = makeSubject<any>();
      vi.spyOn(client, 'executeMutation')
        .mockReturnValueOnce(first.source as OperationResultSource<any>)
        .mockReturnValueOnce((() => {
          first.next(result(1));
          throw new Error('test');
        }) as any);
      const mutation = useMutation('mutation { test }');
      mutation.executeMutation({ id: 1 });
      await expect(mutation.executeMutation({ id: 2 })).rejects.toThrow('test');
      expect(readonly(mutation)).toMatchObject({ fetching: false, data: 1 });
    });

    it('keeps fetching when a prior result arrives while the last one starts', () => {
      const first = makeSubject<any>();
      const second = makeSubject<any>();
      vi.spyOn(client, 'executeMutation')
        .mockReturnValueOnce(first.source as OperationResultSource<any>)
        .mockReturnValueOnce(((sink: any) => {
          first.next(result(1));
          second.source(sink);
        }) as any);
      const mutation = useMutation('mutation { test }');
      mutation.executeMutation({ id: 1 });
      mutation.executeMutation({ id: 2 });
      expect(mutation.fetching.value).toBe(true);
      second.next(result(2));
      expect(readonly(mutation)).toMatchObject({ fetching: false, data: 2 });
    });

    it('updates with the prior execution when a synchronous watcher throws', () => {
      const first = makeSubject<any>();
      vi.spyOn(client, 'executeMutation').mockReturnValueOnce(
        first.source as OperationResultSource<any>
      );
      const mutation = useMutation('mutation { test }');
      mutation.executeMutation({ id: 1 });
      first.next(result('partial', true));

      const stop = watch(
        mutation.fetching,
        () => {
          stop();
          mutation.executeMutation({ id: BigInt(3) });
        },
        { flush: 'sync' }
      );

      expect(() => mutation.executeMutation({ id: 2 })).toThrow();
      first.next(result(1));
      expect(readonly(mutation)).toMatchObject({ fetching: false, data: 1 });
    });
  });

  it('creates requests with variables that a synchronous watcher updates', () => {
    const executeMutation = vi
      .spyOn(client, 'executeMutation')
      .mockReturnValue(makeSubject<any>().source as OperationResultSource<any>);
    const mutation = useMutation('mutation { test }');
    const variables = reactive({ id: 1 });
    watch(mutation.fetching, () => variables.id++, { flush: 'sync' });
    mutation.executeMutation(variables);

    const request = executeMutation.mock.calls[0][0];
    expect(request.variables).toEqual({ id: 2 });
    expect(request.key).toBe(createRequest(request.query, { id: 2 }).key);
  });

  it('stops fetching when a mutation fails to start', async () => {
    const mutation = useMutation('mutation { test }');
    expect(() => mutation.executeMutation({ id: BigInt(1) })).toThrow();
    expect(mutation.fetching.value).toBe(false);

    vi.spyOn(client, 'executeMutation').mockReturnValueOnce((() => {
      throw new Error('test');
    }) as any);
    await expect(mutation.executeMutation({ id: 1 })).rejects.toThrow('test');
    expect(mutation.fetching.value).toBe(false);
  });

  it('does not make an effect that executes it depend on its state', async () => {
    const sources = [makeSubject<any>(), makeSubject<any>()];
    const executeMutation = vi
      .spyOn(client, 'executeMutation')
      .mockReturnValueOnce(sources[0].source as OperationResultSource<any>)
      .mockReturnValueOnce(sources[1].source as OperationResultSource<any>)
      .mockReturnValue(makeSubject<any>().source as OperationResultSource<any>);
    const mutation = useMutation('mutation { test }');
    const id = ref(1);
    const stop = watchEffect(() => {
      mutation.executeMutation({ id: id.value });
    });

    sources[0].next({ data: 1, hasNext: false });
    await nextTick();
    expect(executeMutation).toHaveBeenCalledTimes(1);

    id.value++;
    await nextTick();
    expect(executeMutation).toHaveBeenCalledTimes(2);

    sources[1].next({ data: 2, hasNext: false });
    await nextTick();
    expect(executeMutation).toHaveBeenCalledTimes(2);
    stop();
  });
});
