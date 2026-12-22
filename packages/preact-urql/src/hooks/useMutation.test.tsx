// @vitest-environment jsdom

import { FunctionalComponent as FC, h } from 'preact';
import { render, cleanup, act } from '@testing-library/preact';
import { print } from 'graphql';
import { gql } from '@urql/core';
import { fromValue, delay, makeSubject, pipe } from 'wonka';
import {
  vi,
  expect,
  it,
  beforeEach,
  describe,
  beforeAll,
  afterEach,
  Mock,
} from 'vitest';

import { useMutation } from './useMutation';
import { Provider } from '../context';

const mock = {
  executeMutation: vi.fn(() =>
    pipe(fromValue({ data: 1, error: 2, extensions: { i: 1 } }), delay(200))
  ),
};

const client = mock as { executeMutation: Mock };
const props = {
  query: 'mutation Example { example }',
};

let state: any;
let execute: any;

const MutationUser: FC<typeof props> = ({ query }) => {
  [state, execute] = useMutation(query);
  return h('p', {}, state.data);
};

beforeAll(() => {
  vi.spyOn(globalThis.console, 'error').mockImplementation(() => {
    // do nothing
  });
});

describe('useMutation', () => {
  beforeEach(() => {
    client.executeMutation.mockClear();
    state = undefined;
    execute = undefined;
  });

  afterEach(() => cleanup());

  it('does not execute subscription', () => {
    render(
      h(Provider, {
        value: client as any,
        children: [h(MutationUser, { ...props })],
      })
    );
    expect(client.executeMutation).toBeCalledTimes(0);
  });

  it('executes mutation', () => {
    render(
      h(Provider, {
        value: client as any,
        children: [h(MutationUser, { ...props })],
      })
    );
    const vars = { test: 1234 };
    act(() => {
      execute(vars);
    });
    const call = client.executeMutation.mock.calls[0][0];
    expect(state).toHaveProperty('fetching', true);
    expect(client.executeMutation).toBeCalledTimes(1);
    expect(print(call.query)).toBe(print(gql(props.query)));
    expect(call).toHaveProperty('variables', vars);
  });

  it('respects context changes', () => {
    render(
      h(Provider, {
        value: client as any,
        children: [h(MutationUser, { ...props })],
      })
    );
    const vars = { test: 1234 };
    act(() => {
      execute(vars, { url: 'test' });
    });
    const call = client.executeMutation.mock.calls[0][1];
    expect(call.url).toBe('test');
  });

  describe('on sub update', () => {
    const vars = { test: 1234 };

    it('receives data', async () => {
      const { rerender } = render(
        h(Provider, {
          value: client as any,
          children: [h(MutationUser, { ...props })],
        })
      );
      await execute(vars);
      rerender(
        h(Provider, {
          value: client as any,
          children: [h(MutationUser, { ...props })],
        })
      );

      expect(state).toHaveProperty('data', 1);
      expect(state).toHaveProperty('error', 2);
      expect(state).toHaveProperty('extensions', { i: 1 });
      expect(state).toHaveProperty('fetching', false);
    });
  });

  describe('on overlapping executions', () => {
    const result = (data: any, hasNext = false) => ({ data, hasNext });

    const executeTwice = () => {
      const first = makeSubject<any>();
      const second = makeSubject<any>();
      client.executeMutation
        .mockReturnValueOnce(first.source)
        .mockReturnValueOnce(second.source);
      render(
        h(Provider, {
          value: client as any,
          children: [h(MutationUser, { ...props })],
        })
      );
      const promises: Promise<any>[] = [];
      act(() => {
        promises.push(execute({ id: 1 }));
      });
      act(() => {
        promises.push(execute({ id: 2 }));
      });
      return { first, second, promises };
    };

    it('keeps fetching until the last execution has a result', () => {
      const { first, second } = executeTwice();

      act(() => first.next(result(1)));
      expect(state).toMatchObject({ fetching: true, data: undefined });

      act(() => second.next(result(2)));
      expect(state).toMatchObject({ fetching: false, data: 2 });
    });

    it('ignores results of prior executions that arrive last', async () => {
      const { first, second, promises } = executeTwice();

      act(() => second.next(result(2)));
      act(() => first.next(result('partial', true)));
      expect(state).toMatchObject({ fetching: false, data: 2 });
      act(() => first.next(result(1)));
      expect(state).toMatchObject({ fetching: false, data: 2 });

      // The promises still resolve to the result of their own execution
      expect(await Promise.all(promises)).toMatchObject([
        { data: 1 },
        { data: 2 },
      ]);
    });

    it('updates with the prior execution when the last one fails to start', () => {
      const first = makeSubject<any>();
      client.executeMutation.mockReturnValueOnce(first.source);
      render(
        h(Provider, {
          value: client as any,
          children: [h(MutationUser, { ...props })],
        })
      );
      act(() => {
        execute({ id: 1 });
      });
      act(() => {
        // BigInts can't be serialized
        expect(() => execute({ id: BigInt(2) })).toThrow();
      });
      expect(state).toMatchObject({ fetching: true, data: undefined });

      act(() => first.next(result(1)));
      expect(state).toMatchObject({ fetching: false, data: 1 });
    });

    it('updates with the prior execution when starting the last one throws', async () => {
      const first = makeSubject<any>();
      client.executeMutation
        .mockReturnValueOnce(first.source)
        .mockReturnValueOnce(() => {
          throw new Error('test');
        });
      render(
        h(Provider, {
          value: client as any,
          children: [h(MutationUser, { ...props })],
        })
      );
      act(() => {
        execute({ id: 1 });
      });
      let promise: any;
      act(() => {
        promise = execute({ id: 2 });
      });
      await expect(promise).rejects.toThrow('test');
      expect(state).toMatchObject({ fetching: true, data: undefined });

      act(() => first.next(result(1)));
      expect(state).toMatchObject({ fetching: false, data: 1 });
    });

    it('keeps a prior result that arrives while starting the last one throws', async () => {
      const first = makeSubject<any>();
      client.executeMutation
        .mockReturnValueOnce(first.source)
        .mockReturnValueOnce(() => {
          first.next(result(1));
          throw new Error('test');
        });
      render(
        h(Provider, {
          value: client as any,
          children: [h(MutationUser, { ...props })],
        })
      );
      act(() => {
        execute({ id: 1 });
      });
      let promise: any;
      act(() => {
        promise = execute({ id: 2 });
      });
      await expect(promise).rejects.toThrow('test');
      expect(state).toMatchObject({ fetching: false, data: 1 });
    });

    it('keeps fetching when a prior result arrives while the last one starts', () => {
      const first = makeSubject<any>();
      const second = makeSubject<any>();
      client.executeMutation
        .mockReturnValueOnce(first.source)
        .mockReturnValueOnce((sink: any) => {
          first.next(result(1));
          second.source(sink);
        });
      render(
        h(Provider, {
          value: client as any,
          children: [h(MutationUser, { ...props })],
        })
      );
      act(() => {
        execute({ id: 1 });
      });
      act(() => {
        execute({ id: 2 });
      });
      expect(state).toMatchObject({ fetching: true, data: undefined });
      act(() => second.next(result(2)));
      expect(state).toMatchObject({ fetching: false, data: 2 });
    });

    it('keeps its state when a mutation throws while starting', async () => {
      client.executeMutation.mockReturnValueOnce(() => {
        throw new Error('test');
      });
      render(
        h(Provider, {
          value: client as any,
          children: [h(MutationUser, { ...props })],
        })
      );
      let promise: any;
      act(() => {
        promise = execute({ id: 1 });
      });
      await expect(promise).rejects.toThrow('test');
      expect(state).toMatchObject({ fetching: false, data: undefined });
    });
  });
});
