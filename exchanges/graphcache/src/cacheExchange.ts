import type {
  Exchange,
  Operation,
  OperationResult,
  RequestPolicy,
  CacheOutcome,
} from '@urql/core';
import { formatDocument, makeOperation } from '@urql/core';

import type { Source } from 'wonka';
import {
  filter,
  map,
  merge,
  pipe,
  share,
  fromArray,
  mergeMap,
  empty,
  onPush,
} from 'wonka';

import { _query } from './operations/query';
import { _write } from './operations/write';
import { addMetadata, toRequestPolicy } from './helpers/operation';
import { filterVariables, getMainOperation } from './ast';
import { Store } from './store/store';
import type { Data, Dependencies, CacheExchangeOpts } from './types';

import {
  initDataState,
  clearDataState,
  noopDataState,
  hydrateData,
  reserveLayer,
} from './store/data';

interface OperationResultWithMeta extends Partial<OperationResult> {
  operation: Operation;
  outcome: CacheOutcome;
  dependencies: Dependencies;
  hasNext: boolean;
  blockedRefetch: boolean;
}

type Operations = Set<number>;
type OperationMap = Map<number, Operation>;
type ResultMap = Map<number, Data | null>;
type OptimisticDependencies = Map<number, Dependencies>;
type DependentOperations = Map<string, Operations>;

/** Exchange factory that creates a normalized cache exchange.
 *
 * @param opts - A {@link CacheExchangeOpts} configuration object.
 * @returns the created normalized cache {@link Exchange}.
 *
 * @remarks
 * Graphcache is a normalized cache, enabled by using the `cacheExchange`
 * in place of `@urql/core`’s. A normalized GraphQL cache uses typenames
 * and key fields in the result to share a single copy for each unique
 * entity across all queries.
 *
 * The `cacheExchange` may be passed a {@link CacheExchangeOpts} object
 * to define custom resolvers, custom updates for mutations,
 * optimistic updates, or to add custom key fields per type.
 *
 * @see {@link https://urql.dev/goto/docs/graphcache} for the full Graphcache docs.
 */
export const cacheExchange =
  <C extends Partial<CacheExchangeOpts>>(opts?: C): Exchange =>
  ({ forward, client, dispatchDebug }) => {
    const store = new Store<C>(opts);

    if (opts && opts.storage) {
      store.data.hydrating = true;
      opts.storage.readData().then(entries => {
        hydrateData(store.data, opts!.storage!, entries);
        if (opts.storage!.onCacheHydrated) opts.storage!.onCacheHydrated();
      });
    }

    const optimisticKeysToDependencies: OptimisticDependencies = new Map();
    const mutationResultBuffer: OperationResult[] = [];
    const operations: OperationMap = new Map();
    const results: ResultMap = new Map();
    const blockedDependencies: Dependencies = new Set();
    const requestedRefetch: Operations = new Set();
    const inFlightOperations: Operations = new Set();
    // Queries that deferred a request, and are refetched once their in-flight request completes
    const refetchOperations: Operations = new Set();
    // Reexecutes of in-flight queries that subscription results caused
    const deferredReexecutes = new WeakSet<Operation>();
    const deps: DependentOperations = new Map();
    // The last result of each query, which is delivered again when its refetch is blocked
    const lastResults = new Map<number, OperationResult>();
    // The queries whose results led to each dependent query's reexecute, directly or through
    // other dependent queries' refetches. A dependent query's refetch closes a refetch cycle
    // if its own result is among them
    const refetchCauses = new Map<number, Operations>();

    let reexecutingOperations: Operations = new Set();
    let dependentOperations: Operations = new Set();

    // Mutations with the same variables share an `Operation.key`, so each
    // mutation's optimistic layer is keyed by its client instance instead.
    // The instance is spread by the golden ratio, so that small keys and
    // instances can't add up to another operation's key
    const getLayerKey = (operation: Operation): number => {
      const instance =
        operation.kind === 'mutation' && operation.context._instance;
      return instance
        ? (Math.imul(operation.key, 31) + Math.imul(instance, 0x9e3779b1)) | 0
        : operation.key;
    };

    const isBlockedByOptimisticUpdate = (
      dependencies: Dependencies
    ): boolean => {
      for (const dep of dependencies.values())
        if (blockedDependencies.has(dep)) return true;
      return false;
    };

    const collectPendingOperations = (
      pendingOperations: Operations,
      dependencies: undefined | Dependencies
    ) => {
      if (dependencies) {
        // Collect operations that will be updated due to cache changes
        for (const dep of dependencies.values()) {
          const keys = deps.get(dep);
          if (keys) for (const key of keys.values()) pendingOperations.add(key);
        }
      }
    };

    const executePendingOperations = (
      operation: Operation,
      pendingOperations: Operations,
      isOptimistic: boolean
    ) => {
      // A query's result, and the results that led to its request, cause its dependent queries
      const causes =
        operation.kind === 'query' && refetchCauses.get(operation.key);
      // Reexecute collected operations and delete them from the mapping
      for (const key of pendingOperations.values()) {
        if (key !== operation.key) {
          const op = operations.get(key);
          if (op) {
            // Collect all dependent operations if the reexecuting operation is a query
            if (operation.kind === 'query') {
              dependentOperations.add(key);
              let keyCauses = refetchCauses.get(key);
              if (!keyCauses) refetchCauses.set(key, (keyCauses = new Set()));
              keyCauses.add(operation.key);
              if (causes) for (const cause of causes) keyCauses.add(cause);
            }
            let policy: RequestPolicy = 'cache-first';
            if (requestedRefetch.has(key)) {
              requestedRefetch.delete(key);
              policy = 'cache-and-network';
            }
            // Reexecutes of dependent queries are marked, since they may form refetch cycles.
            // The marker is kept on the context, since exchanges may copy operations
            const reexecute = makeOperation(op.kind, op, {
              ...op.context,
              requestPolicy: policy,
              _graphcacheDependent: true,
            });
            // Subscription results may update a query repeatedly while its request is in-flight,
            // so any request they cause is deferred until the in-flight request completes
            if (
              operation.kind === 'subscription' &&
              inFlightOperations.has(key)
            ) {
              deferredReexecutes.add(reexecute);
              refetchOperations.add(key);
            }
            client.reexecuteOperation(reexecute);
          }
        }
      }

      if (!isOptimistic) {
        // Upon completion, all dependent operations become reexecuting operations, preventing
        // them from reexecuting prior operations again, causing infinite loops
        const _reexecutingOperations = reexecutingOperations;
        reexecutingOperations = dependentOperations;
        if (operation.kind === 'query') {
          reexecutingOperations.add(operation.key);
        }
        (dependentOperations = _reexecutingOperations).clear();
      }
    };

    // Only reexecutes of dependent queries can form refetch cycles, so other operations, like a
    // new consumer's query, are still forwarded when the cache can't answer them. A dependent
    // query's refetch is only blocked if its own result led to the reexecute, since its result
    // would then cause the same reexecutes again
    const isBlockedRefetch = (operation: Operation): boolean => {
      const causes = refetchCauses.get(operation.key);
      return (
        !!operation.context._graphcacheDependent &&
        !!causes &&
        causes.has(operation.key)
      );
    };

    // Checks whether a reexecute's request is deferred until the query's in-flight request
    // completes, in which case the query is refetched then
    const deferRequest = (operation: Operation): boolean =>
      deferredReexecutes.has(operation) &&
      inFlightOperations.has(operation.key);

    // This registers queries with the data layer to ensure commutativity
    const prepareForwardedOperation = (operation: Operation) => {
      let optimistic = false;
      if (operation.kind === 'query') {
        // Pre-reserve the position of the result layer
        reserveLayer(store.data, operation.key);
        operations.set(operation.key, operation);
        inFlightOperations.add(operation.key);
        refetchOperations.delete(operation.key);
        // A request that isn't a dependent query's refetch starts without causes
        if (!operation.context._graphcacheDependent)
          refetchCauses.delete(operation.key);
      } else if (operation.kind === 'teardown') {
        // Delete reference to operation if any exists to release it
        operations.delete(operation.key);
        results.delete(operation.key);
        lastResults.delete(operation.key);
        refetchCauses.delete(operation.key);
        reexecutingOperations.delete(operation.key);
        inFlightOperations.delete(operation.key);
        refetchOperations.delete(operation.key);
        // Mark operation layer as done
        noopDataState(store.data, operation.key);
        return operation;
      } else if (
        operation.kind === 'mutation' &&
        operation.context.requestPolicy !== 'network-only'
      ) {
        const layerKey = getLayerKey(operation);
        operations.set(layerKey, operation);
        // This executes an optimistic update for mutations and registers it if necessary
        initDataState('write', store.data, layerKey, true, false);
        const { dependencies } = _write(
          store,
          operation as any,
          undefined,
          undefined
        );
        clearDataState();
        if (dependencies.size) {
          // Update blocked optimistic dependencies
          for (const dep of dependencies.values()) blockedDependencies.add(dep);
          // Store optimistic dependencies for update
          optimisticKeysToDependencies.set(layerKey, dependencies);
          // Update related queries
          const pendingOperations: Operations = new Set();
          collectPendingOperations(pendingOperations, dependencies);
          executePendingOperations(operation, pendingOperations, true);
          // Mark operation as optimistic
          optimistic = true;
        }
      }

      return makeOperation(
        operation.kind,
        {
          key: operation.key,
          query: formatDocument(operation.query),
          variables: operation.variables
            ? filterVariables(
                getMainOperation(operation.query),
                operation.variables
              )
            : operation.variables,
        },
        { ...operation.context, optimistic }
      );
    };

    // This updates the known dependencies for the passed operation
    const updateDependencies = (op: Operation, dependencies: Dependencies) => {
      for (const dep of dependencies.values()) {
        let depOps = deps.get(dep);
        if (!depOps) deps.set(dep, (depOps = new Set()));
        depOps.add(op.key);
      }
    };

    // Retrieves a query result from cache and adds an `isComplete` hint
    // This hint indicates whether the result is "complete" or not
    const operationResultFromCache = (
      operation: Operation
    ): OperationResultWithMeta => {
      initDataState('read', store.data, undefined, false, false);
      const result = _query(
        store,
        operation,
        results.get(operation.key),
        undefined
      );
      clearDataState();
      const cacheOutcome: CacheOutcome = result.data
        ? !result.partial && !result.hasNext
          ? 'hit'
          : 'partial'
        : 'miss';

      results.set(operation.key, result.data);
      operations.set(operation.key, operation);
      updateDependencies(operation, result.dependencies);

      // This is decided upon reading, since forwarding an operation may change it
      const blockedRefetch = isBlockedRefetch(operation);
      // The causes are kept for the query's request, and are otherwise settled by this read
      if (
        (blockedRefetch || cacheOutcome !== 'miss') &&
        !inFlightOperations.has(operation.key)
      )
        refetchCauses.delete(operation.key);

      return {
        outcome: cacheOutcome,
        operation,
        data: result.data,
        dependencies: result.dependencies,
        hasNext: result.hasNext,
        blockedRefetch,
      };
    };

    // Take any OperationResult and update the cache with it
    const updateCacheWithResult = (
      result: OperationResult,
      pendingOperations: Operations
    ): OperationResult => {
      // Retrieve the original operation to get unfiltered variables
      const layerKey = getLayerKey(result.operation);
      const operation = operations.get(layerKey) || result.operation;
      if (operation.kind === 'mutation') {
        // Collect previous dependencies that have been written for optimistic updates
        const dependencies = optimisticKeysToDependencies.get(layerKey);
        collectPendingOperations(pendingOperations, dependencies);
        optimisticKeysToDependencies.delete(layerKey);
      }

      if (operation.kind === 'subscription' || result.hasNext)
        reserveLayer(store.data, layerKey, true);

      let queryDependencies: undefined | Dependencies;
      let data: Data | null = result.data;
      if (data) {
        // Write the result to cache and collect all dependencies that need to be
        // updated
        initDataState('write', store.data, layerKey, false, false);
        const writeDependencies = _write(
          store,
          operation,
          data,
          result.error
        ).dependencies;
        clearDataState();
        collectPendingOperations(pendingOperations, writeDependencies);
        const prevData =
          operation.kind === 'query' ? results.get(operation.key) : null;
        initDataState('read', store.data, layerKey, false, prevData !== data);
        const queryResult = _query(
          store,
          operation,
          prevData || data,
          result.error
        );
        clearDataState();
        data = queryResult.data;
        if (operation.kind === 'query') {
          // Collect the query's dependencies for future pending operation updates
          queryDependencies = queryResult.dependencies;
          collectPendingOperations(pendingOperations, queryDependencies);
          results.set(operation.key, data);
        }
      } else {
        noopDataState(store.data, layerKey);
      }

      // Update this operation's dependencies if it's a query
      if (queryDependencies) {
        updateDependencies(result.operation, queryDependencies);
      }

      return {
        operation,
        data,
        error: result.error,
        extensions: result.extensions,
        hasNext: result.hasNext,
        stale: result.stale,
      };
    };

    return operations$ => {
      // Filter by operations that are cacheable and attempt to query them from the cache
      const cacheOps$ = pipe(
        operations$,
        filter(
          op =>
            op.kind === 'query' && op.context.requestPolicy !== 'network-only'
        ),
        map(operationResultFromCache),
        share
      );

      const nonCacheOps$ = pipe(
        operations$,
        filter(
          op =>
            op.kind !== 'query' || op.context.requestPolicy === 'network-only'
        )
      );

      // Rebound operations that are incomplete, i.e. couldn't be queried just from the cache
      const cacheMissOps$ = pipe(
        cacheOps$,
        filter(
          res =>
            res.outcome === 'miss' &&
            res.operation.context.requestPolicy !== 'cache-only' &&
            !isBlockedByOptimisticUpdate(res.dependencies) &&
            !res.blockedRefetch &&
            !deferRequest(res.operation)
        ),
        map(res => {
          dispatchDebug({
            type: 'cacheMiss',
            message: 'The result could not be retrieved from the cache',
            operation: res.operation,
          });
          return addMetadata(res.operation, { cacheOutcome: 'miss' });
        })
      );

      // A blocked refetch isn't followed by a newer result, and the Client still awaits one,
      // so the query's last result is delivered again. It stays stale, since its data may be
      // outdated, but executing the query again isn't deduplicated by the Client anymore
      const blockedRefetchResult$ = pipe(
        cacheOps$,
        filter(res => {
          const lastResult = lastResults.get(res.operation.key);
          return (
            res.blockedRefetch &&
            res.outcome === 'miss' &&
            res.operation.context.requestPolicy !== 'cache-only' &&
            !isBlockedByOptimisticUpdate(res.dependencies) &&
            !inFlightOperations.has(res.operation.key) &&
            !!lastResult &&
            !lastResult.hasNext
          );
        }),
        map((res): OperationResult => {
          dispatchDebug({
            type: 'cacheMiss',
            message:
              'The result could not be retrieved from the cache, and its refetch was blocked to prevent a refetch cycle',
            operation: res.operation,
          });
          // The operation isn't marked as a dependent reexecute, so it may be reexecuted
          const context = { ...res.operation.context };
          delete context._graphcacheDependent;
          return {
            ...lastResults.get(res.operation.key)!,
            operation: addMetadata(
              { ...res.operation, context },
              { cacheOutcome: 'miss' }
            ),
            stale: true,
          };
        })
      );

      // Resolve OperationResults that the cache was able to assemble completely and trigger
      // a network request if the current operation's policy is cache-and-network
      const cacheResult$ = pipe(
        cacheOps$,
        filter(
          res =>
            res.outcome !== 'miss' ||
            res.operation.context.requestPolicy === 'cache-only'
        ),
        map((res: OperationResultWithMeta): OperationResult => {
          const { requestPolicy } = res.operation.context;

          // We reexecute requests marked as `cache-and-network`, and partial responses,
          // if we wouldn't cause a request loop
          const shouldReexecute =
            requestPolicy !== 'cache-only' &&
            (res.hasNext ||
              requestPolicy === 'cache-and-network' ||
              (requestPolicy === 'cache-first' &&
                res.outcome === 'partial' &&
                !reexecutingOperations.has(res.operation.key)));
          // Set stale to true anyway, even if the reexecute will be blocked, if a request for
          // the operation is in-flight, since a newer result will follow
          const stale =
            requestPolicy !== 'cache-only' &&
            (shouldReexecute || inFlightOperations.has(res.operation.key));

          const result: OperationResult = {
            operation: addMetadata(res.operation, {
              cacheOutcome: res.outcome,
            }),
            data: res.data,
            error: res.error,
            extensions: res.extensions,
            stale: stale && !res.hasNext,
            hasNext: shouldReexecute && res.hasNext,
          };

          if (!shouldReexecute) {
            /*noop*/
          } else if (!isBlockedByOptimisticUpdate(res.dependencies)) {
            if (!deferRequest(res.operation))
              client.reexecuteOperation(
                toRequestPolicy(
                  operations.get(res.operation.key) || res.operation,
                  'network-only'
                )
              );
          } else if (requestPolicy === 'cache-and-network') {
            requestedRefetch.add(res.operation.key);
          }

          dispatchDebug({
            type: 'cacheHit',
            message: `A requested operation was found and returned from the cache.`,
            operation: res.operation,
            data: {
              value: result,
            },
          });

          return result;
        })
      );

      // Forward operations that aren't cacheable and rebound operations
      // Also update the cache with any network results
      const result$ = pipe(
        merge([nonCacheOps$, cacheMissOps$]),
        map(prepareForwardedOperation),
        forward
      );

      // Results that can immediately be resolved
      const nonOptimisticResults$ = pipe(
        result$,
        filter(
          result =>
            !optimisticKeysToDependencies.has(getLayerKey(result.operation))
        ),
        map(result => {
          const { key } = result.operation;
          let refetch = false;
          if (!result.hasNext) {
            inFlightOperations.delete(key);
            refetch = refetchOperations.delete(key);
          }
          const pendingOperations: Operations = new Set();
          // Update the cache with the incoming API result
          const cacheResult = updateCacheWithResult(result, pendingOperations);
          // Execute all dependent queries
          executePendingOperations(result.operation, pendingOperations, false);
          // The causes of the query's request have been passed on to its dependent queries
          if (!result.hasNext && result.operation.kind === 'query')
            refetchCauses.delete(key);
          if (refetch) {
            // This result is older than the subscription results that deferred a request,
            // so the query is refetched
            cacheResult.stale = true;
            client.reexecuteOperation(
              toRequestPolicy(
                operations.get(key) || result.operation,
                'network-only'
              )
            );
          }
          return cacheResult;
        })
      );

      // Prevent mutations that were previously optimistic from being flushed
      // immediately and instead clear them out slowly
      const optimisticMutationCompletion$ = pipe(
        result$,
        filter(result =>
          optimisticKeysToDependencies.has(getLayerKey(result.operation))
        ),
        mergeMap((result: OperationResult): Source<OperationResult> => {
          const length = mutationResultBuffer.push(result);
          if (length < optimisticKeysToDependencies.size) {
            return empty;
          }

          for (let i = 0; i < mutationResultBuffer.length; i++) {
            reserveLayer(
              store.data,
              getLayerKey(mutationResultBuffer[i].operation)
            );
          }

          blockedDependencies.clear();

          const results: OperationResult[] = [];
          const pendingOperations: Operations = new Set();

          let bufferedResult: OperationResult | void;
          while ((bufferedResult = mutationResultBuffer.shift()))
            results.push(
              updateCacheWithResult(bufferedResult, pendingOperations)
            );

          // Execute all dependent queries as a single batch
          executePendingOperations(result.operation, pendingOperations, false);

          return fromArray(results);
        })
      );

      return pipe(
        merge([
          nonOptimisticResults$,
          optimisticMutationCompletion$,
          cacheResult$,
          blockedRefetchResult$,
        ]),
        onPush(result => {
          const { key, kind } = result.operation;
          if (kind === 'query' && operations.has(key))
            lastResults.set(key, result);
        })
      );
    };
  };
