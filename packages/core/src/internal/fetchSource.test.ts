import { pipe, scan, subscribe, toPromise } from 'wonka';
import {
  vi,
  expect,
  it,
  beforeEach,
  describe,
  beforeAll,
  Mock,
  afterAll,
} from 'vitest';

import { queryOperation, context } from '../test-utils';
import { makeFetchSource } from './fetchSource';
import { gql } from '../gql';
import { OperationResult, Operation } from '../types';
import { makeOperation, noop } from '../utils';

const fetch = (globalThis as any).fetch as Mock;
const abort = vi.fn();

beforeAll(() => {
  (globalThis as any).AbortController = function AbortController() {
    this.signal = undefined;
    this.abort = abort;
  };
});

beforeEach(() => {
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

describe('on success', () => {
  beforeEach(() => {
    fetch.mockResolvedValue({
      status: 200,
      headers: { get: () => 'application/json' },
      text: vi.fn().mockResolvedValue(response),
    });
  });

  it('returns response data', async () => {
    const fetchOptions = {};
    const data = await pipe(
      makeFetchSource(queryOperation, 'https://test.com/graphql', fetchOptions),
      toPromise
    );

    expect(data).toMatchSnapshot();

    expect(fetch).toHaveBeenCalled();
    expect(fetch.mock.calls[0][0]).toBe('https://test.com/graphql');
    expect(fetch.mock.calls[0][1]).toBe(fetchOptions);
  });

  it('uses the mock fetch if given', async () => {
    const fetchOptions = {};
    const fetcher = vi.fn().mockResolvedValue({
      status: 200,
      headers: { get: () => 'application/json' },
      text: vi.fn().mockResolvedValue(response),
    });

    const data = await pipe(
      makeFetchSource(
        {
          ...queryOperation,
          context: {
            ...queryOperation.context,
            fetch: fetcher,
          },
        },
        'https://test.com/graphql',
        fetchOptions
      ),
      toPromise
    );

    expect(data).toMatchSnapshot();
    expect(fetch).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalled();
  });
});

describe('on error', () => {
  beforeEach(() => {
    fetch.mockResolvedValue({
      status: 400,
      statusText: 'Forbidden',
      headers: { get: () => 'application/json' },
      text: vi.fn().mockResolvedValue('{}'),
    });
  });

  it('handles network errors', async () => {
    const error = new Error('test');
    fetch.mockRejectedValue(error);

    const fetchOptions = {};
    const data = await pipe(
      makeFetchSource(queryOperation, 'https://test.com/graphql', fetchOptions),
      toPromise
    );

    expect(data).toHaveProperty('error.networkError', error);
  });

  it('returns error data', async () => {
    const fetchOptions = {};
    const data = await pipe(
      makeFetchSource(queryOperation, 'https://test.com/graphql', fetchOptions),
      toPromise
    );

    expect(data).toMatchSnapshot();
  });

  it('returns error data with status 400 and manual redirect mode', async () => {
    const data = await pipe(
      makeFetchSource(queryOperation, 'https://test.com/graphql', {
        redirect: 'manual',
      }),
      toPromise
    );

    expect(data).toMatchSnapshot();
  });

  it('ignores the error when a result is available', async () => {
    const data = await pipe(
      makeFetchSource(queryOperation, 'https://test.com/graphql', {}),
      toPromise
    );

    expect(data).toMatchSnapshot();
  });
});

describe('on unexpected plain text responses', () => {
  beforeEach(() => {
    fetch.mockResolvedValue({
      status: 200,
      headers: new Map([['Content-Type', 'text/plain']]),
      text: vi.fn().mockResolvedValue('Some Error Message'),
    });
  });

  it('returns error data', async () => {
    const fetchOptions = {};
    const result = await pipe(
      makeFetchSource(queryOperation, 'https://test.com/graphql', fetchOptions),
      toPromise
    );

    expect(result.error).toMatchObject({
      message: '[Network] Some Error Message',
    });
  });
});

describe('on error with non spec-compliant body', () => {
  beforeEach(() => {
    fetch.mockResolvedValue({
      status: 400,
      statusText: 'Forbidden',
      headers: { get: () => 'application/json' },
      text: vi.fn().mockResolvedValue('{"errors":{"detail":"Bad Request"}}'),
    });
  });

  it('handles network errors', async () => {
    const data = await pipe(
      makeFetchSource(queryOperation, 'https://test.com/graphql', {}),
      toPromise
    );

    expect(data).toMatchSnapshot();
    expect(data).toHaveProperty('error.networkError.message', 'Forbidden');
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
      makeFetchSource(queryOperation, 'https://test.com/graphql', {}),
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
      makeFetchSource(queryOperation, 'https://test.com/graphql', {}),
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
});

describe('on teardown while a streamed response is still open', () => {
  beforeAll(() => {
    // A working controller, since the setup file removes the global one
    (globalThis as any).AbortController = function AbortController() {
      const signal: any = new EventTarget();
      signal.aborted = false;
      this.signal = signal;
      this.abort = () => {
        signal.aborted = true;
        signal.reason = new DOMException(
          'This operation was aborted',
          'AbortError'
        );
        signal.dispatchEvent(new Event('abort'));
      };
    };
  });

  afterAll(() => {
    (globalThis as any).AbortController = function AbortController() {
      this.signal = undefined;
      this.abort = abort;
    };
  });

  const transports = {
    'multipart/mixed': {
      contentType: 'multipart/mixed; boundary="-"',
      preamble: '\r\n---',
      part: (json: object) =>
        '\r\nContent-Type: application/json\r\n\r\n' +
        JSON.stringify(json) +
        '\r\n---',
      epilogue: '--\r\n',
    },
    'text/event-stream': {
      contentType: 'text/event-stream',
      preamble: '',
      part: (json: object) => 'data: ' + JSON.stringify(json) + '\n\n',
      epilogue: '',
    },
  };

  it.each([
    ['multipart/mixed', true],
    ['multipart/mixed', false],
    ['text/event-stream', true],
    ['text/event-stream', false],
  ] as const)(
    'does not reject after the request is aborted (%s, async iterable: %s)',
    async (transport, isAsyncIterable) => {
      const { contentType, preamble, part, epilogue } = transports[transport];
      const encoder = new TextEncoder();
      fetch.mockImplementation(async (_url, { signal }) => {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            controller = c;
            c.enqueue(
              encoder.encode(
                preamble +
                  part({ data: { author: { id: '1' } }, hasNext: true })
              )
            );
            setTimeout(() => {
              c.enqueue(
                encoder.encode(
                  part({
                    incremental: [
                      { path: ['author'], data: { name: 'Steve' } },
                    ],
                    hasNext: false,
                  })
                )
              );
              // The end of the stream arrives after the source has ended, and
              // the request has been aborted by then
              setTimeout(() => {
                if (!signal.aborted) {
                  c.enqueue(encoder.encode(epilogue));
                  c.close();
                }
              });
            });
          },
        });
        // Browsers error the body of an aborted request
        signal.addEventListener('abort', () => {
          controller.error(signal.reason);
        });
        return {
          status: 200,
          headers: new Headers({ 'Content-Type': contentType }),
          body: isAsyncIterable ? body : { getReader: () => body.getReader() },
        };
      });

      const fetchOptions: RequestInit = {};
      const results: OperationResult[] = [];
      let unsubscribe: (() => void) | undefined;
      await new Promise<void>(resolve => {
        ({ unsubscribe } = pipe(
          makeFetchSource(
            queryOperation,
            'https://test.com/graphql',
            fetchOptions
          ),
          subscribe(result => {
            results.push(result);
            // Like `toPromise`, end the source as soon as the last result arrives
            if (!result.hasNext) {
              unsubscribe!();
              resolve();
            }
          })
        ));
      });

      // NOTE: The setup file fails the run on unhandled rejections, which are
      // only reported after a macro tick
      await new Promise(resolve => setTimeout(resolve, 20));

      expect(results.map(result => result.hasNext)).toEqual([true, false]);
      expect(results.map(result => result.error)).toEqual([
        undefined,
        undefined,
      ]);
      expect(results[1].data).toEqual({ author: { id: '1', name: 'Steve' } });
      expect(fetchOptions.signal!.aborted).toBe(true);
    }
  );

  it('returns an error when a passed signal aborts the request', async () => {
    // Without a global AbortController, the passed signal isn't replaced
    const PrevAbortController = (globalThis as any).AbortController;
    (globalThis as any).AbortController = undefined;
    try {
      fetch.mockRejectedValue(
        new DOMException('This operation was aborted', 'AbortError')
      );

      const signal = { aborted: true } as AbortSignal;
      const result = await pipe(
        makeFetchSource(queryOperation, 'https://test.com/graphql', {
          signal,
        }),
        toPromise
      );

      expect(result.error!.networkError!.name).toBe('AbortError');
    } finally {
      (globalThis as any).AbortController = PrevAbortController;
    }
  });
});

describe('on multipart/mixed', () => {
  const wrap = (json: object) =>
    '\r\n' +
    'Content-Type: application/json; charset=utf-8\r\n\r\n' +
    JSON.stringify(json) +
    '\r\n---';

  it('listens for more streamed responses', async () => {
    fetch.mockResolvedValue({
      status: 200,
      headers: {
        get() {
          return 'multipart/mixed';
        },
      },
      body: {
        getReader: function () {
          let cancelled = false;
          const results = [
            {
              done: false,
              value: Buffer.from('\r\n---'),
            },
            {
              done: false,
              value: Buffer.from(
                wrap({
                  hasNext: true,
                  data: {
                    author: {
                      id: '1',
                      __typename: 'Author',
                    },
                  },
                })
              ),
            },
            {
              done: false,
              value: Buffer.from(
                wrap({
                  incremental: [
                    {
                      path: ['author'],
                      data: { name: 'Steve' },
                    },
                  ],
                  hasNext: true,
                })
              ),
            },
            {
              done: false,
              value: Buffer.from(wrap({ hasNext: false }) + '--'),
            },
            { done: true },
          ];
          let count = 0;
          return {
            cancel: function () {
              cancelled = true;
            },
            read: function () {
              if (cancelled) throw new Error('No');

              return Promise.resolve(results[count++]);
            },
          };
        },
      },
    });

    const AuthorFragment = gql`
      fragment authorFields on Author {
        name
      }
    `;

    const streamedQueryOperation: Operation = makeOperation(
      'query',
      {
        query: gql`
          query {
            author {
              id
              ...authorFields @defer
            }
          }

          ${AuthorFragment}
        `,
        variables: {},
        key: 1,
      },
      context
    );

    const chunks: OperationResult[] = await pipe(
      makeFetchSource(streamedQueryOperation, 'https://test.com/graphql', {}),
      scan((prev: OperationResult[], item) => [...prev, item], []),
      toPromise
    );

    expect(chunks.length).toEqual(3);

    expect(chunks[0].data).toEqual({
      author: {
        id: '1',
        __typename: 'Author',
      },
    });

    expect(chunks[1].data).toEqual({
      author: {
        id: '1',
        name: 'Steve',
        __typename: 'Author',
      },
    });

    expect(chunks[2].data).toEqual({
      author: {
        id: '1',
        name: 'Steve',
        __typename: 'Author',
      },
    });
  });

  it('unwraps the payload property on the first streamed response', async () => {
    // Reproduction for https://github.com/urql-graphql/urql/issues/3763
    // Some servers (e.g. Apollo Federation's multipart subscriptions) wrap each
    // response in a `payload` property. The first response should be parsed
    // correctly rather than being dropped as "No Content".
    fetch.mockResolvedValue({
      status: 200,
      headers: {
        get() {
          return 'multipart/mixed';
        },
      },
      body: {
        getReader: function () {
          let cancelled = false;
          const results = [
            {
              done: false,
              value: Buffer.from('\r\n---'),
            },
            {
              done: false,
              value: Buffer.from(
                wrap({
                  payload: {
                    data: { count: 0, __typename: 'Subscription' },
                  },
                })
              ),
            },
            {
              done: false,
              value: Buffer.from(
                wrap({
                  payload: {
                    data: { count: 1, __typename: 'Subscription' },
                  },
                })
              ),
            },
            {
              done: false,
              value: Buffer.from(wrap({ hasNext: false }) + '--'),
            },
            { done: true },
          ];
          let count = 0;
          return {
            cancel: function () {
              cancelled = true;
            },
            read: function () {
              if (cancelled) throw new Error('No');

              return Promise.resolve(results[count++]);
            },
          };
        },
      },
    });

    const subscriptionOperation: Operation = makeOperation(
      'subscription',
      {
        query: gql`
          subscription {
            count
          }
        `,
        variables: {},
        key: 1,
      },
      context
    );

    const chunks: OperationResult[] = await pipe(
      makeFetchSource(subscriptionOperation, 'https://test.com/graphql', {}),
      scan((prev: OperationResult[], item) => [...prev, item], []),
      toPromise
    );

    expect(chunks.length).toEqual(3);

    expect(chunks[0].data).toEqual({ count: 0, __typename: 'Subscription' });
    expect(chunks[0].error).toBeUndefined();

    expect(chunks[1].data).toEqual({ count: 1, __typename: 'Subscription' });
    expect(chunks[2].hasNext).toBe(false);
  });

  it('does not wait for the response body to be cancelled', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        // The stream stays open after the last part
        c.enqueue(
          encoder.encode('\r\n---' + wrap({ data: {}, hasNext: false }))
        );
      },
    });
    fetch.mockResolvedValue({
      status: 200,
      headers: new Headers({ 'Content-Type': 'multipart/mixed' }),
      body: {
        getReader() {
          const reader = body.getReader();
          return {
            read: () => reader.read(),
            // Like a `tee()` branch whose other branch is still open
            cancel: () => new Promise(noop),
          };
        },
      },
    });

    const chunks: OperationResult[] = await pipe(
      makeFetchSource(queryOperation, 'https://test.com/graphql', {}),
      scan((prev: OperationResult[], item) => [...prev, item], []),
      toPromise
    );

    expect(chunks.length).toEqual(1);
    expect(chunks[0].hasNext).toBe(false);
  });
});

describe('on text/event-stream', () => {
  const wrap = (json: object) => 'data: ' + JSON.stringify(json) + '\n\n';

  it('listens for streamed responses', async () => {
    fetch.mockResolvedValue({
      status: 200,
      headers: {
        get() {
          return 'text/event-stream';
        },
      },
      body: {
        getReader: function () {
          let cancelled = false;
          const results = [
            {
              done: false,
              value: Buffer.from(
                wrap({
                  hasNext: true,
                  data: {
                    author: {
                      id: '1',
                      __typename: 'Author',
                    },
                  },
                })
              ),
            },
            {
              done: false,
              value: Buffer.from(
                wrap({
                  incremental: [
                    {
                      path: ['author'],
                      data: { name: 'Steve' },
                    },
                  ],
                  hasNext: true,
                })
              ),
            },
            {
              done: false,
              value: Buffer.from(wrap({ hasNext: false })),
            },
            { done: true },
          ];
          let count = 0;
          return {
            cancel: function () {
              cancelled = true;
            },
            read: function () {
              if (cancelled) throw new Error('No');

              return Promise.resolve(results[count++]);
            },
          };
        },
      },
    });

    const AuthorFragment = gql`
      fragment authorFields on Author {
        name
      }
    `;

    const streamedQueryOperation: Operation = makeOperation(
      'query',
      {
        query: gql`
          query {
            author {
              id
              ...authorFields @defer
            }
          }

          ${AuthorFragment}
        `,
        variables: {},
        key: 1,
      },
      context
    );

    const chunks: OperationResult[] = await pipe(
      makeFetchSource(streamedQueryOperation, 'https://test.com/graphql', {}),
      scan((prev: OperationResult[], item) => [...prev, item], []),
      toPromise
    );

    expect(chunks.length).toEqual(3);

    expect(chunks[0].data).toEqual({
      author: {
        id: '1',
        __typename: 'Author',
      },
    });

    expect(chunks[1].data).toEqual({
      author: {
        id: '1',
        name: 'Steve',
        __typename: 'Author',
      },
    });

    expect(chunks[2].data).toEqual({
      author: {
        id: '1',
        name: 'Steve',
        __typename: 'Author',
      },
    });
  });

  it('decodes multi-byte characters that are split across Buffer chunks', async () => {
    const name = 'Zoë 🎉';
    const body = Buffer.from(wrap({ hasNext: false, data: { name } }));
    // Split in the middle of both the 2-byte `ë` and the 4-byte emoji
    const splits = [body.indexOf(0xc3) + 1, body.indexOf(0xf0) + 2];
    const results = [
      { done: false, value: body.subarray(0, splits[0]) },
      { done: false, value: body.subarray(splits[0], splits[1]) },
      { done: false, value: body.subarray(splits[1]) },
      { done: true },
    ];

    fetch.mockResolvedValue({
      status: 200,
      headers: { get: () => 'text/event-stream' },
      body: {
        getReader: () => {
          let count = 0;
          return {
            cancel: () => {},
            read: () => Promise.resolve(results[count++]),
          };
        },
      },
    });

    const chunks: OperationResult[] = await pipe(
      makeFetchSource(queryOperation, 'https://test.com/graphql', {}),
      scan((prev: OperationResult[], item) => [...prev, item], []),
      toPromise
    );

    expect(chunks[chunks.length - 1].data).toEqual({ name });
  });

  it('merges deferred results on the root-type', async () => {
    fetch.mockResolvedValue({
      status: 200,
      headers: {
        get() {
          return 'text/event-stream';
        },
      },
      body: {
        getReader: function () {
          let cancelled = false;
          const results = [
            {
              done: false,
              value: Buffer.from(
                wrap({
                  hasNext: true,
                  data: {
                    author: {
                      id: '1',
                      __typename: 'Author',
                    },
                  },
                })
              ),
            },
            {
              done: false,
              value: Buffer.from(
                wrap({
                  incremental: [
                    {
                      path: [],
                      data: { author: { name: 'Steve' } },
                    },
                  ],
                  hasNext: true,
                })
              ),
            },
            {
              done: false,
              value: Buffer.from(wrap({ hasNext: false })),
            },
            { done: true },
          ];
          let count = 0;
          return {
            cancel: function () {
              cancelled = true;
            },
            read: function () {
              if (cancelled) throw new Error('No');

              return Promise.resolve(results[count++]);
            },
          };
        },
      },
    });

    const AuthorFragment = gql`
      fragment authorFields on Query {
        author {
          name
        }
      }
    `;

    const streamedQueryOperation: Operation = makeOperation(
      'query',
      {
        query: gql`
          query {
            author {
              id
              ...authorFields @defer
            }
          }

          ${AuthorFragment}
        `,
        variables: {},
        key: 1,
      },
      context
    );

    const chunks: OperationResult[] = await pipe(
      makeFetchSource(streamedQueryOperation, 'https://test.com/graphql', {}),
      scan((prev: OperationResult[], item) => [...prev, item], []),
      toPromise
    );

    expect(chunks.length).toEqual(3);

    expect(chunks[0].data).toEqual({
      author: {
        id: '1',
        __typename: 'Author',
      },
    });

    expect(chunks[1].data).toEqual({
      author: {
        id: '1',
        name: 'Steve',
        __typename: 'Author',
      },
    });

    expect(chunks[2].data).toEqual({
      author: {
        id: '1',
        name: 'Steve',
        __typename: 'Author',
      },
    });
  });
});
