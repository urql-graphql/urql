// @vitest-environment jsdom
import { vi, expect, it, beforeEach, describe, Mock } from 'vitest';

// Note: Testing for hooks is not yet supported in Enzyme - https://github.com/airbnb/enzyme/issues/2011
vi.mock('../context', async () => {
  const d = { data: 1234, error: 5678 };
  const { merge, fromValue, never } =
    await vi.importActual<typeof import('wonka')>('wonka');
  const mock = {
    executeSubscription: vi.fn(() => merge([fromValue(d), never])),
  };

  return {
    useClient: () => mock,
  };
});

import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { renderHook } from '@testing-library/react';
import { CombinedError, OperationContext } from '@urql/core';
import { fromValue, makeSubject, merge, never } from 'wonka';

import { useSubscription, UseSubscriptionState } from './useSubscription';
import { useClient } from '../context';

// @ts-ignore
const client = useClient() as { executeSubscription: Mock };
const query = 'subscription Example { example }';

let state: UseSubscriptionState<any> | undefined;
let execute: ((_opts?: Partial<OperationContext>) => void) | undefined;

const SubscriptionUser = ({
  q,
  handler,
  context,
  pause = false,
}: {
  q: string;
  handler?: (_prev: any, _data: any) => any;
  context?: Partial<OperationContext>;
  pause?: boolean;
}) => {
  [state, execute] = useSubscription({ query: q, context, pause }, handler);
  return <p>{state.data}</p>;
};

beforeEach(() => {
  client.executeSubscription.mockReset();
  client.executeSubscription.mockImplementation(() =>
    merge([fromValue({ data: 1234, error: 5678 }), never])
  );
  state = undefined;
});

describe('on initial useEffect', () => {
  it('initialises default state', () => {
    renderer.create(<SubscriptionUser q={query} />);
    expect(state).toMatchSnapshot();
  });

  it('executes subscription', () => {
    renderer.create(<SubscriptionUser q={query} />);
    expect(client.executeSubscription).toBeCalledTimes(1);
  });
});

it('should support setting context in useSubscription params', () => {
  const context = { url: 'test' };
  act(() => {
    renderer.create(<SubscriptionUser q={query} context={context} />);
  });
  expect(client.executeSubscription).toBeCalledWith(
    {
      key: expect.any(Number),
      query: expect.any(Object),
      variables: {},
    },
    {
      url: 'test',
    }
  );
});

it('calls handler', () => {
  const handler = vi.fn();
  const wrapper = renderer.create(
    <SubscriptionUser q={query} handler={handler} />
  );
  wrapper.update(<SubscriptionUser q={query} handler={handler} />);
  expect(handler).toBeCalledWith(undefined, 1234);
});

describe('execute subscription', () => {
  it('triggers subscription execution', () => {
    renderer.create(<SubscriptionUser q={query} />);
    act(() => execute && execute());
    expect(client.executeSubscription).toBeCalledTimes(2);
  });
});

describe('fetching', () => {
  it('remains active when subscription results arrive', () => {
    const subject = makeSubject<{ data: number }>();
    client.executeSubscription.mockReturnValue(subject.source);
    const { result } = renderHook(() => useSubscription({ query }));

    act(() => subject.next({ data: 1234 }));

    expect(result.current[0].fetching).toBe(true);
  });

  it('becomes inactive when the subscription completes', () => {
    const subject = makeSubject<{ data: number }>();
    client.executeSubscription.mockReturnValue(subject.source);
    const { result } = renderHook(() => useSubscription({ query }));

    expect(result.current[0].fetching).toBe(true);
    act(() => subject.complete());
    expect(result.current[0].fetching).toBe(false);
  });

  it('preserves subscription errors on completion', () => {
    const subject = makeSubject<{
      data: undefined;
      error: CombinedError;
    }>();
    const error = new CombinedError({ networkError: new Error('test') });
    client.executeSubscription.mockReturnValue(subject.source);
    const { result } = renderHook(() => useSubscription({ query }));

    act(() => subject.next({ data: undefined, error }));
    act(() => subject.complete());

    expect(result.current[0]).toMatchObject({ fetching: false, error });
  });

  it('becomes active again when a completed subscription is restarted', () => {
    const subject = makeSubject<{ data: number }>();
    client.executeSubscription.mockReturnValueOnce(subject.source);
    const { result } = renderHook(() => useSubscription({ query }));

    act(() => subject.complete());
    expect(result.current[0].fetching).toBe(false);

    client.executeSubscription.mockReturnValue(never);
    act(() => result.current[1]());
    expect(result.current[0].fetching).toBe(true);
  });

  it('becomes active when a paused subscription is executed', () => {
    client.executeSubscription.mockReturnValue(never);
    const { result } = renderHook(() =>
      useSubscription({ query, pause: true })
    );

    expect(result.current[0].fetching).toBe(false);
    act(() => result.current[1]());
    expect(result.current[0].fetching).toBe(true);
  });

  it('remains active after local Strict Mode cleanup', () => {
    const subject = makeSubject<{ data: number }>();
    client.executeSubscription.mockReturnValue(subject.source);
    const { result } = renderHook(() => useSubscription({ query }), {
      wrapper: React.StrictMode,
    });

    expect(result.current[0].fetching).toBe(true);
  });
});

describe('pause', () => {
  const props = { q: query };

  it('skips executing the query if pause is true', () => {
    renderer.create(<SubscriptionUser {...props} pause={true} />);
    expect(client.executeSubscription).not.toBeCalled();
  });

  it('skips executing queries if pause updates to true', () => {
    const wrapper = renderer.create(<SubscriptionUser {...props} />);

    wrapper.update(<SubscriptionUser {...props} pause={true} />);
    wrapper.update(<SubscriptionUser {...props} pause={true} />);
    expect(client.executeSubscription).toBeCalledTimes(1);
    expect(state).toMatchObject({ fetching: false });
  });
});
