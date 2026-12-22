// @vitest-environment jsdom

import { expect, it, describe, vi } from 'vitest';
import {
  type OperationResult,
  type OperationResultSource,
  createClient,
  gql,
} from '@urql/core';
import { flush } from 'solid-js';
import { makeSubject } from 'wonka';
import { createMutation } from './createMutation';
import { setup } from './test-utils';

const QUERY = gql`
  mutation {
    test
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

describe('createMutation', () => {
  it('should have expected state before and after finish', async () => {
    const subject = makeSubject<any>();
    const clientMutation = vi
      .spyOn(client, 'executeMutation')
      .mockImplementation(
        () => subject.source as OperationResultSource<OperationResult>
      );

    const [[state, execute], dispose] = setup(() =>
      createMutation<{ test: boolean }, { variable: number }>(QUERY)
    );

    expect(state).toMatchObject({
      data: undefined,
      stale: false,
      fetching: false,
      error: undefined,
      extensions: undefined,
      operation: undefined,
    });

    const promise = execute({ variable: 1 });
    flush();
    expect(state).toMatchObject({
      data: undefined,
      stale: false,
      fetching: true,
      error: undefined,
      extensions: undefined,
      operation: undefined,
    });
    expect(clientMutation).toHaveBeenCalledTimes(1);

    subject.next({ data: { test: true }, stale: false });
    flush();
    expect(state).toMatchObject({
      data: { test: true },
      stale: false,
      fetching: false,
      error: undefined,
      extensions: undefined,
    });
    await expect(promise).resolves.toMatchObject({ data: { test: true } });

    dispose();
  });

  it('should reset the previous result when executed again', () => {
    const subject = makeSubject<any>();
    vi.spyOn(client, 'executeMutation').mockImplementation(
      () => subject.source as OperationResultSource<OperationResult>
    );

    const [[state, execute], dispose] = setup(() =>
      createMutation<{ test: boolean }, { variable: number }>(QUERY)
    );

    execute({ variable: 1 });
    subject.next({ data: { test: true }, stale: false });
    flush();
    expect(state.data).toEqual({ test: true });

    execute({ variable: 2 });
    flush();
    expect(state.fetching).toBe(true);
    expect(state.data).toBeUndefined();

    dispose();
  });
});
