// @vitest-environment jsdom

import { describe, it, vi } from 'vitest';
import {
  type Client,
  type OperationResult,
  type OperationResultSource,
  createClient,
} from '@urql/core';
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library';
import { Loading, createComponent } from 'solid-js';
import { makeSubject } from 'wonka';
import { createQuery, type CreateQueryArgs } from './createQuery';
import { Provider } from './context';

// These tests build the component tree with `createComponent` instead of JSX,
// since compiling Solid 2 JSX requires a Vite version this repository doesn't use.

const mockClient = (suspense: boolean) => {
  const client = createClient({ url: '/graphql', exchanges: [], suspense });
  const subject =
    makeSubject<Pick<OperationResult<{ test: boolean }, any>, 'data'>>();
  vi.spyOn(client, 'executeQuery').mockImplementation(
    () => subject.source as OperationResultSource<OperationResult>
  );
  return { client, subject };
};

const renderPage = (
  client: Client,
  args: CreateQueryArgs<{ test: boolean }, { variable: number }>
) => {
  const Page = () => {
    const [state, refetch] = createQuery(args);

    const button = document.createElement('button');
    button.dataset.testid = 'refetch';
    button.addEventListener('click', () => refetch());

    return [button, () => `data: ${String(state.data?.test)}`];
  };

  render(() =>
    createComponent(Provider, {
      value: client,
      get children() {
        return createComponent(Loading, {
          fallback: 'loading',
          get children() {
            return createComponent(Page, {});
          },
        });
      },
    })
  );
};

describe('createQuery suspense', () => {
  it('should not suspend', async () => {
    const { client, subject } = mockClient(false);
    renderPage(client, { query: '{ test }' });

    await waitFor(() => screen.getByText('data: undefined'));

    subject.next({ data: { test: true } });
    await waitFor(() => screen.getByText('data: true'));

    fireEvent.click(screen.getByTestId('refetch'));

    subject.next({ data: { test: false } });
    await waitFor(() => screen.getByText('data: false'));
  });

  it('should suspend', async () => {
    const { client, subject } = mockClient(true);
    renderPage(client, { query: '{ test }' });

    await waitFor(() => screen.getByText('loading'));

    subject.next({ data: { test: true } });
    await waitFor(() => screen.getByText('data: true'));
  });

  it('context suspend should override client suspend', async () => {
    const { client, subject } = mockClient(false);
    renderPage(client, { query: '{ test }', context: { suspense: true } });

    await waitFor(() => screen.getByText('loading'));

    subject.next({ data: { test: true } });
    await waitFor(() => screen.getByText('data: true'));
  });
});
