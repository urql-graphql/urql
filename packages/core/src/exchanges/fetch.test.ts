// @vitest-environment jsdom
/// <reference types="vitest/jsdom" />

import { empty, fromValue, pipe, Source, subscribe, toPromise } from 'wonka';
import {
  vi,
  expect,
  it,
  beforeEach,
  describe,
  beforeAll,
  Mock,
  afterEach,
  afterAll,
} from 'vitest';

import { Client } from '../client';
import { makeOperation } from '../utils';
import { queryOperation } from '../test-utils';
import { OperationContext, OperationResult } from '../types';
import { fetchExchange } from './fetch';

const fetch = (globalThis as any).fetch as Mock;
const abort = vi.fn();

beforeAll(() => {
  (globalThis as any).AbortController = function AbortController() {
    this.signal = undefined;
    this.abort = abort;
  };
});

afterEach(() => {
  fetch.mockClear();
  abort.mockClear();
});

afterAll(() => {
  (globalThis as any).AbortController = undefined;
});

const response = JSON.stringify({
  status: 200,
  data: {
    data: {
      user: 1200,
    },
  },
});

const exchangeArgs = {
  dispatchDebug: vi.fn(),
  forward: () => empty as Source<OperationResult>,
  client: {
    debugTarget: {
      dispatchEvent: vi.fn(),
    },
  } as any as Client,
};

describe('on success', () => {
  beforeEach(() => {
    fetch.mockResolvedValue({
      status: 200,
      headers: { get: () => 'application/json' },
      text: vi.fn().mockResolvedValue(response),
    });
  });

  it('returns response data', async () => {
    const fetchOptions = vi.fn().mockReturnValue({});

    const data = await pipe(
      fromValue({
        ...queryOperation,
        context: {
          ...queryOperation.context,
          fetchOptions,
        },
      }),
      fetchExchange(exchangeArgs),
      toPromise
    );

    expect(data).toMatchSnapshot();
    expect(fetchOptions).toHaveBeenCalled();
    expect(fetch.mock.calls[0][1].body).toMatchSnapshot();
  });
});

describe('on error', () => {
  beforeEach(() => {
    fetch.mockResolvedValue({
      status: 400,
      headers: { get: () => 'application/json' },
      text: vi.fn().mockResolvedValue(JSON.stringify({})),
    });
  });

  it('returns error data', async () => {
    const data = await pipe(
      fromValue(queryOperation),
      fetchExchange(exchangeArgs),
      toPromise
    );

    expect(data).toMatchSnapshot();
  });

  it('returns error data with status 400 and manual redirect mode', async () => {
    const fetchOptions = vi.fn().mockReturnValue({ redirect: 'manual' });

    const data = await pipe(
      fromValue({
        ...queryOperation,
        context: {
          ...queryOperation.context,
          fetchOptions,
        },
      }),
      fetchExchange(exchangeArgs),
      toPromise
    );

    expect(data).toMatchSnapshot();
  });

  it('ignores the error when a result is available', async () => {
    fetch.mockResolvedValue({
      status: 400,
      headers: { get: () => 'application/json' },
      text: vi.fn().mockResolvedValue(response),
    });

    const data = await pipe(
      fromValue(queryOperation),
      fetchExchange(exchangeArgs),
      toPromise
    );

    expect(data.data).toEqual(JSON.parse(response).data);
  });
});

describe('on teardown', () => {
  const fail = () => {
    expect(true).toEqual(false);
  };

  it('does not start the outgoing request on immediate teardowns', async () => {
    fetch.mockImplementation(async () => {
      await new Promise(() => {
        /*noop*/
      });
    });

    const { unsubscribe } = pipe(
      fromValue(queryOperation),
      fetchExchange(exchangeArgs),
      subscribe(fail)
    );

    unsubscribe();

    // NOTE: We can only observe the async iterator's final run after a macro tick
    await new Promise(resolve => setTimeout(resolve));
    expect(fetch).toHaveBeenCalledTimes(0);
    expect(abort).toHaveBeenCalledTimes(1);
  });

  it('aborts the outgoing request', async () => {
    fetch.mockResolvedValue({
      status: 200,
      headers: new Map([['Content-Type', 'application/json']]),
      text: vi.fn().mockResolvedValue('{ "data": null }'),
    });

    const { unsubscribe } = pipe(
      fromValue(queryOperation),
      fetchExchange(exchangeArgs),
      subscribe(() => {
        /*noop*/
      })
    );

    await new Promise(resolve => setTimeout(resolve));
    unsubscribe();

    // NOTE: We can only observe the async iterator's final run after a macro tick
    await new Promise(resolve => setTimeout(resolve));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(abort).toHaveBeenCalledTimes(1);
  });

  it('does not call the query', () => {
    fetch.mockResolvedValue(new Response('text', { status: 200 }));

    pipe(
      fromValue(
        makeOperation('teardown', queryOperation, queryOperation.context)
      ),
      fetchExchange(exchangeArgs),
      subscribe(fail)
    );

    expect(fetch).toHaveBeenCalledTimes(0);
    expect(abort).toHaveBeenCalledTimes(0);
  });
});

describe('with a caller signal', () => {
  const TestAbortController = jsdom.window
    .AbortController as typeof AbortController;

  const execute = (fetchOptions: OperationContext['fetchOptions']) =>
    pipe(
      fromValue({
        ...queryOperation,
        context: { ...queryOperation.context, fetchOptions },
      }),
      fetchExchange(exchangeArgs)
    );

  const waitForRequest = () =>
    new Promise<AbortSignal>(started => {
      fetch.mockImplementation((_url, { signal }: { signal: AbortSignal }) => {
        started(signal);
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        });
      });
    });

  beforeEach(() => {
    vi.stubGlobal('AbortController', TestAbortController);
    fetch.mockImplementation(async (_url, { signal }: RequestInit) => {
      if (signal?.aborted) throw signal.reason;
      return new Response(response, {
        headers: { 'Content-Type': 'application/json' },
      });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('passes an already-aborted signal to fetch and returns an AbortError', async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await pipe(
      execute({ signal: controller.signal }),
      toPromise
    );

    expect(result.error?.networkError).toBe(controller.signal.reason);
    expect(result.error?.networkError?.name).toBe('AbortError');
    expect(result.hasNext).toBe(false);
  });

  it('aborts an in-flight request using the signal from the options factory', async () => {
    const controller = new AbortController();
    const reason = new Error('Cancel this request');
    const fetchOptions = vi.fn(() => ({ signal: controller.signal }));
    const started = waitForRequest();
    const result = pipe(execute(fetchOptions), toPromise);
    const signal = await started;

    controller.abort(reason);

    expect(signal.aborted).toBe(true);
    expect((await result).error?.networkError).toBe(reason);
    expect(fetchOptions).toHaveBeenCalledTimes(1);
  });

  it('returns an AbortError when a streamed response body is aborted', async () => {
    const controller = new AbortController();
    const reading = new Promise<AbortSignal>(started => {
      fetch.mockImplementation(
        async (_url, { signal }: { signal: AbortSignal }) => {
          const body = new ReadableStream(
            {
              start(stream) {
                signal.addEventListener('abort', () =>
                  stream.error(signal.reason)
                );
              },
              pull() {
                started(signal);
              },
            },
            { highWaterMark: 0 }
          );
          return {
            status: 200,
            headers: new Map([['Content-Type', 'text/event-stream']]),
            body: { getReader: () => body.getReader() },
          };
        }
      );
    });
    const result = pipe(execute({ signal: controller.signal }), toPromise);
    const signal = await reading;

    controller.abort();

    expect(signal.aborted).toBe(true);
    expect((await result).error?.networkError).toBe(controller.signal.reason);
  });

  it('removes the abort listener when a request completes', async () => {
    const { signal } = new AbortController();
    const add = vi.spyOn(signal, 'addEventListener');
    const remove = vi.spyOn(signal, 'removeEventListener');

    const result = await pipe(execute({ signal }), toPromise);

    expect(result.data).toEqual(JSON.parse(response).data);
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
    expect(signal.aborted).toBe(false);
  });

  it('still aborts on teardown and removes the listener from the caller signal', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const started = waitForRequest();
    const onResult = vi.fn();
    const client = new Client({
      url: queryOperation.context.url,
      exchanges: [fetchExchange],
    });
    const { unsubscribe } = client
      .query(queryOperation.query, queryOperation.variables, {
        fetchOptions: { signal: controller.signal },
      })
      .subscribe(onResult);
    const signal = await started;

    unsubscribe();
    await new Promise(resolve => setTimeout(resolve));

    expect(signal.aborted).toBe(true);
    expect(controller.signal.aborted).toBe(false);
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
    expect(onResult).not.toHaveBeenCalled();
  });

  it('passes through the caller signal when AbortController is unavailable', async () => {
    const { signal } = new AbortController();
    vi.stubGlobal('AbortController', undefined);

    await pipe(execute({ signal }), toPromise);

    expect(fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ signal })
    );
  });
});
