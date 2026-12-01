import { type Accessor, isWrappable, reconcile } from 'solid-js';

/** A value, or an {@link Accessor} returning that value. */
export type MaybeAccessor<T> = T | Accessor<T>;

/** Returns the value of a {@link MaybeAccessor}, calling it when it is an accessor. */
export const access = <T>(value: MaybeAccessor<T>): T =>
  typeof value === 'function' ? (value as Accessor<T>)() : value;

/** Turns a {@link MaybeAccessor} into an {@link Accessor}. */
export const asAccessor = <T>(value: MaybeAccessor<T>): Accessor<T> =>
  typeof value === 'function' ? (value as Accessor<T>) : () => value;

/** Writes new result data into a store draft, keeping the identity of unchanged parts.
 *
 * @remarks
 * Data is reconciled positionally into the previous data when both are
 * objects (or both arrays); otherwise it is replaced. Positional, because
 * keyed `reconcile` in solid-js 2.0.4 doesn't keep the identity of matching
 * nested objects.
 */
export const updateData = <Data>(draft: { data?: Data }, next: Data) => {
  const prev: unknown = draft.data;
  if (
    isWrappable(prev) &&
    isWrappable(next) &&
    Array.isArray(prev) === Array.isArray(next)
  ) {
    reconcile(next, null)(prev);
  } else {
    draft.data = next;
  }
};
