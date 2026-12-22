/* eslint-disable react-hooks/rules-of-hooks */

import type { Ref } from 'vue';
import { shallowRef } from 'vue';
import type { Sink } from 'wonka';
import { pipe, onPush, filter, toPromise, take } from 'wonka';

import type {
  Client,
  AnyVariables,
  CombinedError,
  Operation,
  OperationContext,
  OperationResult,
  DocumentInput,
} from '@urql/core';

import { useClient } from './useClient';
import {
  createRequestWithArgs,
  type MaybeRefOrGetter,
  useRequestState,
} from './utils';

/** State of the last mutation executed by {@link useMutation}.
 *
 * @remarks
 * `UseMutationResponse` is returned by {@link useMutation} and
 * gives you the {@link OperationResult} of the last executed mutation,
 * and a {@link UseMutationResponse.executeMutation} method to
 * start mutations.
 *
 * Even if the mutation document passed to {@link useMutation} changes,
 * the state isn’t reset, so you can keep displaying the previous result.
 */
export interface UseMutationResponse<T, V extends AnyVariables = AnyVariables> {
  /** Indicates whether `useMutation` is currently executing a mutation. */
  fetching: Ref<boolean>;
  /** Indicates that the mutation result is not fresh.
   *
   * @remarks
   * The `stale` flag is set to `true` when a new result for the mutation
   * is expected.
   * This is mostly unused for mutations and will rarely affect you, and
   * is more relevant for queries.
   *
   * @see {@link OperationResult.stale} for the source of this value.
   */
  stale: Ref<boolean>;
  /** Reactive {@link OperationResult.data} for the executed mutation. */
  data: Ref<T | undefined>;
  /** Reactive {@link OperationResult.error} for the executed mutation. */
  error: Ref<CombinedError | undefined>;
  /** Reactive {@link OperationResult.extensions} for the executed mutation. */
  extensions: Ref<Record<string, any> | undefined>;
  /** Reactive {@link Operation} that the current state is for.
   *
   * @remarks
   * This is the mutation {@link Operation} that has last been executed.
   * When {@link UseQueryState.fetching} is `true`, this is the
   * last `Operation` that the current state was for.
   */
  operation: Ref<Operation<T, V> | undefined>;
  /** The {@link OperationResult.hasNext} for the executed query. */
  hasNext: Ref<boolean>;
  /** Triggers {@link useMutation} to execute its GraphQL mutation operation.
   *
   * @param variables - variables using which the mutation will be executed.
   * @param context - optionally, context options that will be merged with
   * the `Client`’s options.
   * @returns the {@link OperationResult} of the mutation.
   *
   * @remarks
   * When called, {@link useMutation} will start the GraphQL mutation
   * it currently holds and use the `variables` passed to it.
   *
   * Once the mutation response comes back from the API, its
   * returned promise will resolve to the mutation’s {@link OperationResult}
   * and the {@link UseMutationResponse} will be updated with the result, unless
   * the mutation has been executed again in the meantime.
   *
   * @example
   * ```ts
   * const result = useMutation(UpdateTodo);
   * const start = async ({ id, title }) => {
   *   const result = await result.executeMutation({ id, title });
   * };
   */
  executeMutation(
    variables: V,
    context?: Partial<OperationContext>
  ): Promise<OperationResult<T>>;
}

/** Function to create a GraphQL mutation, run by passing variables to {@link UseMutationResponse.executeMutation}
 *
 * @param query - a GraphQL mutation document which `useMutation` will execute.
 * @returns a {@link UseMutationResponse} object.
 *
 * @remarks
 * `useMutation` allows GraphQL mutations to be defined inside Vue `setup` functions,
 * and keeps its state after the mutation is started. Mutations can be started by calling
 * {@link UseMutationResponse.executeMutation} with variables.
 *
 * The returned result updates when a mutation is executed and keeps
 * track of the last mutation result.
 *
 * @see {@link https://urql.dev/goto/docs/basics/vue#mutations} for `useMutation` docs.
 *
 * @example
 * ```ts
 * import { gql, useMutation } from '@urql/vue';
 *
 * const UpdateTodo = gql`
 *   mutation ($id: ID!, $title: String!) {
 *     updateTodo(id: $id, title: $title) {
 *       id, title
 *     }
 *   }
 * `;
 *
 * export default {
 *   setup() {
 *     const result = useMutation(UpdateTodo);
 *     const start = async ({ id, title }) => {
 *       const result = await result.executeMutation({ id, title });
 *     };
 *     // ...
 *   },
 * };
 * ```
 */
export function useMutation<T = any, V extends AnyVariables = AnyVariables>(
  query: DocumentInput<T, V>
): UseMutationResponse<T, V> {
  return callUseMutation(query);
}

export function callUseMutation<T = any, V extends AnyVariables = AnyVariables>(
  query: MaybeRefOrGetter<DocumentInput<T, V>>,
  client: Ref<Client> = useClient()
): UseMutationResponse<T, V> {
  const data: Ref<T | undefined> = shallowRef();

  const { fetching, operation, extensions, stale, error, hasNext } =
    useRequestState<T, V>();

  // These aren't reactive, since effects that execute the mutation would otherwise
  // depend on its state, and execute it again on each result
  let executions = 0;
  let lastExecution = 0;
  let isPending = false;
  let lastResult: OperationResult<T, V> | undefined;

  return {
    data,
    stale,
    fetching,
    error,
    operation,
    extensions,
    hasNext,
    executeMutation(
      variables: V,
      context?: Partial<OperationContext>
    ): Promise<OperationResult<T, V>> {
      // The state is for the last mutation that was executed, so results of
      // prior executions, which may still be in-flight, must not update it.
      // A mutation replaces prior ones once it has started or has a result
      const execution = ++executions;

      // If the mutation fails to start, the state is still for the prior one
      const attempt = <R>(start: () => R): R => {
        try {
          return start();
        } catch (error) {
          fetching.value = isPending;
          throw error;
        }
      };

      const source = attempt(() => {
        fetching.value = true;
        return client.value.executeMutation<T, V>(
          createRequestWithArgs<T, V>({ query, variables }),
          context || {}
        );
      });

      return pipe(
        (sink: Sink<OperationResult<T, V>>) => {
          attempt(() => source(sink));
          if (execution > lastExecution) {
            lastExecution = execution;
            fetching.value = isPending = true;
          }
        },
        onPush(result => {
          if (execution < lastExecution) return;
          lastExecution = execution;
          isPending = false;

          // Updating a ref may synchronously trigger a watcher that executes another
          // mutation, whose result must then not be overwritten by this one
          lastResult = result;
          const update = <R>(ref: Ref<R>, value: R) => {
            if (result === lastResult) ref.value = value;
          };

          update(data, result.data);
          update(stale, result.stale);
          update(fetching, isPending);
          update(error, result.error);
          update(operation, result.operation);
          update(extensions, result.extensions);
          update(hasNext, result.hasNext);
        }),
        filter(result => !result.hasNext),
        take(1),
        toPromise
      );
    },
  };
}
