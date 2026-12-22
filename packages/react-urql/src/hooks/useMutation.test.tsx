// @vitest-environment jsdom

import { vi, expect, it, beforeEach, describe, Mock } from 'vitest';

// Note: Testing for hooks is not yet supported in Enzyme - https://github.com/airbnb/enzyme/issues/2011
vi.mock('../context', async () => {
  const { delay, fromValue, pipe } =
    await vi.importActual<typeof import('wonka')>('wonka');

  const mock = {
    executeMutation: vi.fn(() =>
      pipe(fromValue({ data: 1, error: 2, extensions: { i: 1 } }), delay(200))
    ),
  };

  return {
    useClient: () => mock,
  };
});

import { print } from 'graphql';
import { gql } from '@urql/core';
import React from 'react';
import { fromValue, makeSubject } from 'wonka';
import { render } from '@testing-library/react';
import renderer, { act } from 'react-test-renderer';

import { useClient } from '../context';
import { useMutation } from './useMutation';
import { deferDispatch } from './state';

// @ts-ignore
const client = useClient() as { executeMutation: Mock };

const props = {
  query: 'mutation Example { example }',
};

let state: any;
let execute: any;

const MutationUser = ({ query }: { query: any }) => {
  const [s, e] = useMutation(query);
  state = s;
  execute = e;
  return <p>{s.data}</p>;
};

beforeEach(() => {
  vi.useFakeTimers();

  vi.spyOn(globalThis.console, 'error').mockImplementation(() => {
    // do nothing
  });

  client.executeMutation.mockClear();
  state = undefined;
  execute = undefined;
});

describe('on initial useEffect', () => {
  it('initialises default state', () => {
    renderer.create(<MutationUser {...props} />);
    expect(state).toMatchSnapshot();
  });

  it('does not execute subscription', () => {
    renderer.create(<MutationUser {...props} />);
    expect(client.executeMutation).toBeCalledTimes(0);
  });
});

describe('on execute', () => {
  const vars = { test: 1234 };

  it('sets fetching to true', () => {
    renderer.create(<MutationUser {...props} />);
    act(() => {
      execute(vars);
    });
    expect(state).toHaveProperty('fetching', true);
  });

  it('calls executeMutation', () => {
    renderer.create(<MutationUser {...props} />);
    act(() => {
      execute(vars);
    });
    expect(client.executeMutation).toBeCalledTimes(1);
  });

  it('calls executeMutation with query', () => {
    renderer.create(<MutationUser {...props} />);
    act(() => {
      execute(vars);
    });

    const call = client.executeMutation.mock.calls[0][0];
    expect(print(call.query)).toBe(print(gql(props.query)));
  });

  it('calls executeMutation with variables', () => {
    renderer.create(<MutationUser {...props} />);
    act(() => {
      execute(vars);
    });
    expect(client.executeMutation.mock.calls[0][0]).toHaveProperty(
      'variables',
      vars
    );
  });

  it('can adjust context in executeMutation', () => {
    renderer.create(<MutationUser {...props} />);
    act(() => {
      execute(vars, { url: 'test' });
    });
    expect(client.executeMutation.mock.calls[0][1].url).toBe('test');
  });
});

describe('on subscription update', () => {
  it('forwards data response', () => {
    const wrapper = renderer.create(<MutationUser {...props} />);
    execute();
    act(() => {
      vi.advanceTimersByTime(200);
      wrapper.update(<MutationUser {...props} />);
    });
    expect(state).toHaveProperty('data', 1);
  });

  it('forwards error response', () => {
    const wrapper = renderer.create(<MutationUser {...props} />);
    execute();
    act(() => {
      vi.advanceTimersByTime(200);
      wrapper.update(<MutationUser {...props} />);
    });
    expect(state).toHaveProperty('error', 2);
  });

  it('forwards extensions response', () => {
    const wrapper = renderer.create(<MutationUser {...props} />);
    execute();
    act(() => {
      vi.advanceTimersByTime(200);
      wrapper.update(<MutationUser {...props} />);
    });
    expect(state).toHaveProperty('extensions', { i: 1 });
  });

  it('sets fetching to false', () => {
    const wrapper = renderer.create(<MutationUser {...props} />);
    wrapper.update(<MutationUser {...props} />);

    execute();
    act(() => {
      vi.advanceTimersByTime(200);
      wrapper.update(<MutationUser {...props} />);
    });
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
    renderer.create(<MutationUser {...props} />);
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
    renderer.create(<MutationUser {...props} />);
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
    renderer.create(<MutationUser {...props} />);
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

  // In Strict Mode, a child's effects are remounted before the effects of the
  // component that owns the mutation
  it('starts fetching when a child executes during a Strict Mode remount', () => {
    const second = makeSubject<any>();
    client.executeMutation
      .mockReturnValueOnce(fromValue(result(1)))
      .mockReturnValueOnce(second.source);

    const Child = ({ onMount }: { onMount: (variables: any) => void }) => {
      React.useEffect(() => {
        onMount({});
      }, []);
      return null;
    };

    const Parent = () => {
      const [s, e] = useMutation<any, any>(props.query);
      state = s;
      return <Child onMount={e} />;
    };

    render(<Parent />, { wrapper: React.StrictMode });
    expect(client.executeMutation).toBeCalledTimes(2);
    expect(state).toMatchObject({ fetching: true, data: undefined });

    act(() => second.next(result(2)));
    expect(state).toMatchObject({ fetching: false, data: 2 });
  });

  it('keeps a synchronous result of a child executing during a Strict Mode remount', () => {
    const first = makeSubject<any>();
    client.executeMutation
      .mockReturnValueOnce(first.source)
      .mockReturnValueOnce(fromValue(result(2)));

    const Child = ({ onMount }: { onMount: (variables: any) => void }) => {
      React.useEffect(() => {
        onMount({});
      }, []);
      return null;
    };

    const Parent = () => {
      const [s, e] = useMutation<any, any>(props.query);
      state = s;
      return <Child onMount={e} />;
    };

    render(<Parent />, { wrapper: React.StrictMode });
    expect(client.executeMutation).toBeCalledTimes(2);
    expect(state).toMatchObject({ fetching: false, data: 2 });

    act(() => first.next(result(1)));
    expect(state).toMatchObject({ fetching: false, data: 2 });
  });

  it('keeps a prior result that arrives while starting the last one throws', async () => {
    const first = makeSubject<any>();
    client.executeMutation
      .mockReturnValueOnce(first.source)
      .mockReturnValueOnce(() => {
        first.next(result(1));
        throw new Error('test');
      });
    renderer.create(<MutationUser {...props} />);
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
    renderer.create(<MutationUser {...props} />);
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
    renderer.create(<MutationUser {...props} />);
    let promise: any;
    act(() => {
      promise = execute({ id: 1 });
    });
    await expect(promise).rejects.toThrow('test');
    expect(state).toMatchObject({ fetching: false, data: undefined });
  });

  it('does not replace a result with a deferred fetching state', async () => {
    const subject = makeSubject<any>();
    client.executeMutation.mockReturnValueOnce((sink: any) => {
      subject.source(sink);
      // This runs before updates that are deferred after the mutation starts
      Promise.resolve().then(() => subject.next(result(1)));
    });
    renderer.create(<MutationUser {...props} />);

    await act(async () => {
      let promise: any;
      // Updates are deferred while another one is dispatched
      deferDispatch(() => {
        promise = execute({ id: 1 });
      }, {});
      await promise;
    });
    expect(state).toMatchObject({ fetching: false, data: 1 });
  });
});
