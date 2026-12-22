import type { Client } from '@urql/core';
import { createContext, useContext } from 'solid-js';

export const Context = createContext<Client>();

/** Provides a {@link Client} to `createQuery`, `createMutation` and `createSubscription`.
 *
 * @remarks
 * In Solid 2 a context is its own provider, so `Provider` is the context itself:
 * `<Provider value={client}>...</Provider>`.
 */
export const Provider = Context;

export type UseClient = () => Client;
export const useClient: UseClient = () => {
  try {
    return useContext(Context);
  } catch (error) {
    if (process.env.NODE_ENV !== 'production') {
      const message =
        "No client has been specified using urql's Provider. please create a client and add a Provider.";
      console.error(message);
      throw new Error(message);
    }

    throw error;
  }
};
