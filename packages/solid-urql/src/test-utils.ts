import { createRoot, flush } from 'solid-js';

/** Runs `fn` in a new reactive root, flushes, and returns its result with the root's `dispose`.
 *
 * @remarks
 * Solid 2 refuses writes from inside an owned scope, so tests create
 * primitives here and then act on them (set signals, execute) outside it.
 */
export const setup = <T>(fn: () => T): [T, () => void] => {
  const result = createRoot(dispose => [fn(), dispose] as [T, () => void]);
  flush();
  return result;
};
