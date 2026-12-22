/* eslint-disable react-hooks/exhaustive-deps */

import type { Source } from 'wonka';
import { pipe, subscribe, onEnd } from 'wonka';
import * as React from 'react';

import type {
  GraphQLRequestParams,
  AnyVariables,
  CombinedError,
  OperationContext,
  Operation,
} from '@urql/core';

import { useClient } from '../context';
import { useRequest } from './useRequest';

import {
  deferDispatch,
  initialState,
  computeNextState,
  hasDepsChanged,
} from './state';

// React 18 drops render-phase updates when it rebases updates that were skipped,
// which may restore the state of an earlier source with the same inputs. Hence,
// sources are numbered in the order they've been created in
const sourceIds = new WeakMap<Source<any>, number>();
let nextSourceId = 0;

const trackSource = <T extends Source<any>>(source: T): T => {
  sourceIds.set(source, nextSourceId++);
  return source;
};

const isNewerSource = (
  source: Source<any> | null,
  prevSource: Source<any> | null
) =>
  !!source &&
  !!prevSource &&
  sourceIds.get(source)! > sourceIds.get(prevSource)!;

/** Input arguments for the {@link useSubscription} hook.
 *
 * @param query - The GraphQL subscription document that `useSubscription` executes.
 * @param variables - The variables for the GraphQL subscription that `useSubscription` executes.
 */
export type UseSubscriptionArgs<
  Variables extends AnyVariables = AnyVariables,
  Data = any,
> = {
  /** Prevents {@link useSubscription} from automatically starting GraphQL subscriptions.
   *
   * @remarks
   * `pause` may be set to `true` to stop {@link useSubscription} from starting its subscription
   * automatically. The hook will stop receiving updates from the {@link Client}
   * and won’t start the subscription operation, until either it’s set to `false`
   * or the {@link UseSubscriptionExecute} function is called.
   */
  pause?: boolean;
  /** Updates the {@link OperationContext} for the executed GraphQL subscription operation.
   *
   * @remarks
   * `context` may be passed to {@link useSubscription}, to update the {@link OperationContext}
   * of a subscription operation. This may be used to update the `context` that exchanges
   * will receive for a single hook.
   *
   * Hint: This should be wrapped in a `useMemo` hook, to make sure that your
   * component doesn’t infinitely update.
   *
   * @example
   * ```ts
   * const [result, reexecute] = useSubscription({
   *   query,
   *   context: useMemo(() => ({
   *     additionalTypenames: ['Item'],
   *   }), [])
   * });
   * ```
   */
  context?: Partial<OperationContext>;
} & GraphQLRequestParams<Data, Variables>;

/** Combines previous data with an incoming subscription result’s data.
 *
 * @remarks
 * A `SubscriptionHandler` may be passed to {@link useSubscription} to
 * aggregate subscription results into a combined {@link UseSubscriptionState.data}
 * value.
 *
 * This is useful when a subscription event delivers a single item, while
 * you’d like to display a list of events.
 *
 * @example
 * ```ts
 * const NotificationsSubscription = gql`
 *   subscription { newNotification { id, text } }
 * `;
 *
 * const combineNotifications = (notifications = [], data) => {
 *   return [...notifications, data.newNotification];
 * };
 *
 * const [result, executeSubscription] = useSubscription(
 *   { query: NotificationsSubscription },
 *   combineNotifications,
 * );
 * ```
 */
export type SubscriptionHandler<T, R> = (prev: R | undefined, data: T) => R;

/** State of the current subscription, your {@link useSubscription} hook is executing.
 *
 * @remarks
 * `UseSubscriptionState` is returned (in a tuple) by {@link useSubscription} and
 * gives you the updating {@link OperationResult} of GraphQL subscriptions.
 *
 * If a {@link SubscriptionHandler} has been passed to `useSubscription` then
 * {@link UseSubscriptionState.data} is instead the updated data as returned
 * by the handler, otherwise it’s the latest result’s data.
 *
 * Hint: Even when the query and variables passed to {@link useSubscription} change,
 * this state preserves the prior state.
 */
export interface UseSubscriptionState<
  Data = any,
  Variables extends AnyVariables = AnyVariables,
> {
  /** Indicates whether `useSubscription`’s subscription is active.
   *
   * @remarks
   * When `useSubscription` starts a subscription, the `fetching` flag
   * is set to `true` and will remain `true` until the subscription
   * completes on the API, or the {@link UseSubscriptionArgs.pause}
   * flag is set to `true`.
   */
  fetching: boolean;
  /** Indicates that the subscription result is not fresh.
   *
   * @remarks
   * This is mostly unused for subscriptions and will rarely affect you, and
   * is more relevant for queries.
   *
   * @see {@link OperationResult.stale} for the source of this value.
   */
  stale: boolean;
  /** The {@link OperationResult.data} for the executed subscription, or data returned by a handler.
   *
   * @remarks
   * `data` will be set to the last {@link OperationResult.data} value
   * received for the subscription.
   *
   * It will instead be set to the values that {@link SubscriptionHandler}
   * returned, if a handler has been passed to {@link useSubscription}.
   */
  data?: Data;
  /** The {@link OperationResult.error} for the executed subscription. */
  error?: CombinedError;
  /** The {@link OperationResult.extensions} for the executed mutation. */
  extensions?: Record<string, any>;
  /** The {@link Operation} that the current state is for.
   *
   * @remarks
   * This is the subscription {@link Operation} that is currently active.
   * When {@link UseSubscriptionState.fetching} is `true`, this is the
   * last `Operation` that the current state was for.
   */
  operation?: Operation<Data, Variables>;
}

/** Triggers {@link useSubscription} to reexecute a GraphQL subscription operation.
 *
 * @param opts - optionally, context options that will be merged with the hook's
 * {@link UseSubscriptionArgs.context} options and the `Client`’s options.
 *
 * @remarks
 * When called, {@link useSubscription} will restart the GraphQL subscription
 * operation it currently holds. If {@link UseSubscriptionArgs.pause} is set
 * to `true`, it will start executing the subscription.
 *
 * ```ts
 * const [result, executeSubscription] = useSubscription({
 *   query,
 *   pause: true,
 * });
 *
 * const start = () => {
 *   executeSubscription();
 * };
 * ```
 */
export type UseSubscriptionExecute = (opts?: Partial<OperationContext>) => void;

/** Result tuple returned by the {@link useSubscription} hook.
 *
 * @remarks
 * Similarly to a `useState` hook’s return value,
 * the first element is the {@link useSubscription}’s state,
 * a {@link UseSubscriptionState} object,
 * and the second is used to imperatively re-execute or start the subscription
 * via a {@link UseMutationExecute} function.
 */
export type UseSubscriptionResponse<
  Data = any,
  Variables extends AnyVariables = AnyVariables,
> = [UseSubscriptionState<Data, Variables>, UseSubscriptionExecute];

/** Hook to run a GraphQL subscription and get updated GraphQL results.
 *
 * @param args - a {@link UseSubscriptionArgs} object, to pass a `query`, `variables`, and options.
 * @param handler - optionally, a {@link SubscriptionHandler} function to combine multiple subscription results.
 * @returns a {@link UseSubscriptionResponse} tuple of a {@link UseSubscriptionState} result, and an execute function.
 *
 * @remarks
 * `useSubscription` allows GraphQL subscriptions to be defined and executed.
 * Given {@link UseSubscriptionArgs.query}, it executes the GraphQL subscription with the
 * context’s {@link Client}.
 *
 * The returned result updates when the `Client` has new results
 * for the subscription, and `data` is updated with the result’s data
 * or with the `data` that a `handler` returns.
 *
 * @example
 * ```ts
 * import { gql, useSubscription } from 'urql';
 *
 * const NotificationsSubscription = gql`
 *   subscription { newNotification { id, text } }
 * `;
 *
 * const combineNotifications = (notifications = [], data) => {
 *   return [...notifications, data.newNotification];
 * };
 *
 * const Notifications = () => {
 *   const [result, executeSubscription] = useSubscription(
 *     { query: NotificationsSubscription },
 *     combineNotifications,
 *   );
 *   // ...
 * };
 * ```
 */
export function useSubscription<
  Data = any,
  Result = Data,
  Variables extends AnyVariables = AnyVariables,
>(
  args: UseSubscriptionArgs<Variables, Data>,
  handler?: SubscriptionHandler<Data, Result>
): UseSubscriptionResponse<Result, Variables> {
  const client = useClient();
  const request = useRequest(args.query, args.variables as Variables);

  const handlerRef = React.useRef<
    SubscriptionHandler<Data, Result> | undefined
  >(handler);
  handlerRef.current = handler;

  const source = React.useMemo(
    () =>
      !args.pause
        ? trackSource(client.executeSubscription(request, args.context))
        : null,
    [client, request, args.pause, args.context]
  );

  const deps = [client, request, args.context, args.pause] as const;

  const [state, setState] = React.useState(
    () => [source, { ...initialState, fetching: !!source }, deps] as const
  );

  let currentResult = state[1];
  if (
    source !== state[0] &&
    (hasDepsChanged(state[2], deps) || isNewerSource(source, state[0]))
  ) {
    setState([
      source,
      (currentResult = computeNextState(state[1], { fetching: !!source })),
      deps,
    ]);
  }

  const subscribedSource = React.useRef<typeof source>(null);

  React.useEffect(() => {
    const source = state[0];

    let isCurrent = true;
    let isActive = !!source;
    // When the effect is remounted, its source may have completed before
    const isRemounted = !!source && source === subscribedSource.current;
    subscribedSource.current = source;

    // Updates `fetching` and applies a result, if there is one. Dispatches may
    // be deferred, so whether the source is still active is checked when the
    // update is handed to React, rather than when the result arrives
    const dispatchUpdate = (
      result: Partial<UseSubscriptionState<Data, Variables>> | null
    ) => {
      // After a cleanup, `fetching` is up to the next effect, but a deferred
      // result has still been received
      if (!isCurrent && !result) return;

      const fetching = isCurrent ? isActive : undefined;
      setState(prevState => {
        // React 18 drops the render-phase update above when it rebases updates
        // that were skipped, so it may have to be applied here again
        const isOutdated = prevState[0]
          ? isNewerSource(source, prevState[0])
          : hasDepsChanged(prevState[2], deps);
        const state: typeof prevState =
          fetching !== undefined && isOutdated
            ? [source, computeNextState(prevState[1], { fetching }), deps]
            : prevState;

        // Results don't have a `fetching` flag, so it's compared separately. If
        // `executeSubscription` has queued a new source, it's up to that source
        const nextFetching =
          fetching === undefined || state[0] !== source
            ? state[1].fetching
            : fetching;
        const prevResult = { ...state[1], fetching: false };
        const nextResult = result
          ? computeNextState(prevResult, result as Partial<typeof prevResult>)
          : prevResult;
        if (nextResult === prevResult && state[1].fetching === nextFetching)
          return state;

        const data =
          result &&
          handlerRef.current &&
          nextResult.data != null &&
          state[1].data !== nextResult.data
            ? (handlerRef.current(state[1].data, nextResult.data) as any)
            : nextResult.data;

        return [
          state[0],
          { ...nextResult, data, fetching: nextFetching },
          state[2],
        ];
      });
    };

    const subscription =
      source &&
      pipe(
        source,
        onEnd(() => {
          isActive = false;
          deferDispatch(dispatchUpdate, null);
        }),
        subscribe(result => {
          deferDispatch(dispatchUpdate, result as any);
        })
      );

    if (isRemounted) deferDispatch(dispatchUpdate, null);

    return () => {
      isCurrent = false;
      if (subscription) subscription.unsubscribe();
    };
  }, [state[0]]);

  // This is the imperative execute function passed to the user
  const executeSubscription = React.useCallback(
    (opts?: Partial<OperationContext>) => {
      const source = trackSource(
        client.executeSubscription(request, {
          ...args.context,
          ...opts,
        })
      );

      deferDispatch(setState, state => [
        source,
        state[1].fetching ? state[1] : { ...state[1], fetching: true },
        deps,
      ]);
    },
    [client, request, args.context, args.pause]
  );

  return [currentResult, executeSubscription];
}
