import {
  type AnyVariables,
  type OperationContext,
  type DocumentInput,
  type OperationResult,
  type RequestPolicy,
  createRequest,
} from '@urql/core';
import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  onCleanup,
  untrack,
} from 'solid-js';
import { useClient } from './context';
import { type MaybeAccessor, asAccessor, updateData } from './utils';
import type { Source } from 'wonka';
import { filter, onEnd, pipe, subscribe, take } from 'wonka';

/** Triggers {@link createQuery} to execute a new GraphQL query operation.
 *
 * @remarks
 * When called, {@link createQuery} will re-execute the GraphQL query operation
 * it currently holds, even if {@link CreateQueryArgs.pause} is set to `true`.
 *
 * This is useful for executing a paused query or re-executing a query
 * and get a new network result, by passing a new request policy.
 *
 * ```ts
 * const [result, reExecuteQuery] = createQuery({ query });
 *
 * const refresh = () => {
 *   // Re-execute the query with a network-only policy, skipping the cache
 *   reExecuteQuery({ requestPolicy: 'network-only' });
 * };
 * ```
 *
 */
export type CreateQueryExecute = (opts?: Partial<OperationContext>) => void;

/** State of the current query, your {@link createQuery} hook is executing.
 *
 * @remarks
 * `CreateQueryState` is returned (in a tuple) by {@link createQuery} and
 * gives you the updating {@link OperationResult} of GraphQL queries.
 *
 * Even when the query and variables passed to {@link createQuery} change,
 * this state preserves the prior state and sets the `fetching` flag to
 * `true`.
 * This allows you to display the previous state, while implementing
 * a separate loading indicator separately.
 */
export type CreateQueryState<
  Data = any,
  Variables extends AnyVariables = AnyVariables,
> = OperationResult<Data, Variables> & {
  /** Indicates whether `createQuery` is waiting for a new result.
   *
   * @remarks
   * When `createQuery` is passed a new query and/or variables, it will
   * start executing the new query operation and `fetching` is set to
   * `true` until a result arrives.
   *
   * Hint: This is subtly different than whether the query is actually
   * fetching, and doesn’t indicate whether a query is being re-executed
   * in the background. For this, see {@link CreateQueryState.stale}.
   */
  fetching: boolean;
};

/**
 * Input arguments for the {@link createQuery} hook.
 */
export type CreateQueryArgs<
  Data = any,
  Variables extends AnyVariables = AnyVariables,
> = {
  /** The GraphQL query that `createQuery` executes. */
  query: DocumentInput<Data, Variables>;

  /** The variables for the GraphQL {@link CreateQueryArgs.query} that `createQuery` executes. */
  variables?: MaybeAccessor<Variables>;

  /** Updates the {@link RequestPolicy} for the executed GraphQL query operation.
   *
   * @remarks
   * `requestPolicy` modifies the {@link RequestPolicy} of the GraphQL query operation
   * that `createQuery` executes, and indicates a caching strategy for cache exchanges.
   *
   * For example, when set to `'cache-and-network'`, {@link createQuery} will
   * receive a cached result with `stale: true` and an API request will be
   * sent in the background.
   *
   * @see {@link OperationContext.requestPolicy} for where this value is set.
   */
  requestPolicy?: MaybeAccessor<RequestPolicy>;

  /** Updates the {@link OperationContext} for the executed GraphQL query operation.
   *
   * @remarks
   * `context` may be passed to {@link createQuery}, to update the {@link OperationContext}
   * of a query operation. This may be used to update the `context` that exchanges
   * will receive for a single hook.
   *
   * In order to re-execute query on context change pass {@link Accessor} instead
   * of raw value.
   */
  context?: MaybeAccessor<Partial<OperationContext>>;

  /** Prevents {@link createQuery} from automatically executing GraphQL query operations.
   *
   * @remarks
   * `pause` may be set to `true` to stop {@link createQuery} from executing
   * automatically. The hook will stop receiving updates from the {@link Client}
   * and won’t execute the query operation, until either it’s set to `false`
   * or the {@link CreateQueryExecute} function is called.
   */
  pause?: MaybeAccessor<boolean>;
};

/** Result tuple returned by the {@link createQuery} hook.
 *
 * @remarks
 * the first element is the {@link createQuery}’s result and state,
 * a {@link CreateQueryState} object,
 * and the second is used to imperatively re-execute the query
 * via a {@link CreateQueryExecute} function.
 */
export type CreateQueryResult<
  Data = any,
  Variables extends AnyVariables = AnyVariables,
> = [CreateQueryState<Data, Variables>, CreateQueryExecute];

/** Hook to run a GraphQL query and get updated GraphQL results.
 *
 * @param args - a {@link CreateQueryArgs} object, to pass a `query`, `variables`, and options.
 * @returns a {@link CreateQueryResult} tuple of a {@link CreateQueryState} result, and re-execute function.
 *
 * @remarks
 * `createQuery` allows GraphQL queries to be defined and executed.
 * Given {@link CreateQueryArgs.query}, it executes the GraphQL query with the
 * context’s {@link Client}.
 *
 * The returned result updates when the `Client` has new results
 * for the query, and changes when your input `args` change.
 *
 * Additionally, if the `suspense` option is enabled on the `Client`,
 * reading `data` suspends (inside a `<Loading>` boundary) until a result
 * arrives, instead of indicating that it’s waiting for a result via
 * {@link CreateQueryState.fetching}.
 *
 * @example
 * ```tsx
 * import { gql, createQuery } from '@urql/solid';
 *
 * const TodosQuery = gql`
 *   query { todos { id, title } }
 * `;
 *
 * const Todos = () => {
 *   const [result, reExecuteQuery] = createQuery({
 *     query: TodosQuery,
 *   });
 *   // ...
 * };
 * ```
 */
export const createQuery = <
  Data = any,
  Variables extends AnyVariables = AnyVariables,
>(
  args: CreateQueryArgs<Data, Variables>
): CreateQueryResult<Data, Variables> => {
  const client = useClient();
  const getContext = asAccessor(args.context);
  const getPause = asAccessor(args.pause);
  const getRequestPolicy = asAccessor(args.requestPolicy);
  const getVariables = asAccessor(args.variables);

  // Combine suspense param coming from context and client with context being priority
  const isSuspense = createMemo(() => {
    const ctx = getContext();
    if (ctx !== undefined && ctx.suspense !== undefined) {
      return ctx.suspense;
    }

    return client.suspense;
  });

  const execute = (
    opts?: Partial<OperationContext>
  ): Execution<Data, Variables> => {
    const request = createRequest(args.query, getVariables() as any);
    const context: Partial<OperationContext> = {
      requestPolicy: getRequestPolicy(),
      ...getContext(),
      ...opts,
    };

    return { source: client.executeQuery(request, context) };
  };

  // The operation currently executed, or `undefined` while paused.
  // It's recomputed when the arguments change and overwritten by `executeQuery`.
  const [execution, setExecution] = createSignal<
    Execution<Data, Variables> | undefined
  >(() => (getPause() === true ? undefined : execute()), { equals: false });

  // The initial state is a snapshot of the arguments on creation.
  const initialResult = untrack((): CreateQueryState<Data, Variables> => {
    const request = createRequest(args.query, getVariables() as any);
    const context: Partial<OperationContext> = {
      requestPolicy: getRequestPolicy(),
      ...getContext(),
    };

    return {
      operation: client.createRequestOperation('query', request, context),
      fetching: getPause() !== true,
      data: undefined,
      error: undefined,
      extensions: undefined,
      hasNext: false,
      stale: false,
    };
  });

  const [result, setResult] =
    createStore<CreateQueryState<Data, Variables>>(initialResult);

  createEffect(execution, current => {
    if (current === undefined) {
      setResult(draft => {
        draft.fetching = false;
        draft.stale = false;
        draft.hasNext = false;
      });

      return;
    }

    setResult(draft => {
      draft.fetching = true;
      draft.stale = false;
      draft.hasNext = false;
    });

    const applyResult = (res: OperationResult<Data, Variables>) => {
      setResult(draft => {
        updateData(draft, res.data);
        draft.stale = !!res.stale;
        draft.fetching = false;
        draft.error = res.error;
        draft.operation = res.operation;
        draft.extensions = res.extensions;
        draft.hasNext = res.hasNext;
      });
    };

    let received = false;
    const subscription = pipe(
      current.source,
      onEnd(() => {
        setResult(draft => {
          draft.fetching = false;
          draft.stale = false;
          draft.hasNext = false;
        });
      }),
      subscribe(res => {
        received = true;
        applyResult(res);
      })
    );

    // With suspense, this effect is held until a `<Loading>` boundary resolves,
    // so the result that resolved it may have been delivered before we subscribed.
    if (!received && current.result !== undefined) {
      applyResult(current.result);
    }

    return subscription.unsubscribe;
  });

  // With suspense, `data` is read through this async memo, which stays pending
  // until the current operation delivers a fresh result.
  const ready = createMemo((): true | Promise<true> => {
    const current = execution();
    if (current === undefined || !isSuspense()) return true;

    return new Promise<true>(resolve => {
      const subscription = pipe(
        current.source,
        filter(res => !res.stale),
        take(1),
        subscribe(res => {
          current.result = res;
          resolve(true);
        })
      );
      onCleanup(subscription.unsubscribe);
    });
  });

  const executeQuery: CreateQueryExecute = opts => {
    setExecution(() => execute(opts));
  };

  const handler = {
    get(
      target: CreateQueryState<Data, Variables>,
      prop: keyof CreateQueryState<Data, Variables>
    ): any {
      if (prop === 'data' && isSuspense()) ready();
      return Reflect.get(target, prop);
    },
  };

  const proxy = new Proxy(result, handler);
  return [proxy, executeQuery];
};

/** A wrapper around an executed operation’s source.
 *
 * @remarks
 * {@link OperationResultSource} is thenable, so it can't be returned from a
 * Solid computation as is: Solid would wait for it like a promise.
 */
type Execution<Data, Variables extends AnyVariables> = {
  source: Source<OperationResult<Data, Variables>>;
  /** The first fresh result, recorded when suspense waits for it. */
  result?: OperationResult<Data, Variables>;
};
