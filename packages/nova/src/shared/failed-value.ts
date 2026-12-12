import { PrismError } from '@niscorp/prism';
import { RenderError, reportWithoutThrowing } from './errors';
import type { NovaError } from './errors';

export type ValuePlace = { actionId?: string; component?: string; prop?: string };

export type FailedValueReporter = (error: Error, written: Record<string, unknown>, place?: ValuePlace) => void;

const toFailedValueError = (error: Error, written: Record<string, unknown>, place: ValuePlace): RenderError => {
  const { actionId, component, prop } = place;
  const where = Object.entries({ prop, component, action: actionId }).flatMap(([what, name]) => (name === undefined ? [] : [`${what} "${name}"`]));
  const prism = error instanceof PrismError ? { prism: error.code, op: error.context?.op, path: error.context?.path } : {};
  const message = `a $prism value failed to compute${where.length === 0 ? '' : `, ${where.join(' of ')}`}: ${error.message}`;
  return new RenderError(message, { ...place, ...prism, value: written }, { cause: error });
};

// A shell draws the same value again and again. Keyed by the value as written, which lives as long as its definition,
// and by the code, because a value that fails before its data arrives can fail for another reason later.
export const createFailedValueReporter = (onError: (error: NovaError) => void): FailedValueReporter => {
  const reported = new WeakMap<object, Set<string | undefined>>();
  return (error, written, place = {}) => {
    const codes = reported.get(written) ?? new Set();
    const code = error instanceof PrismError ? error.code : undefined;
    if (codes.has(code)) return;
    reported.set(written, codes.add(code));
    reportWithoutThrowing(onError, toFailedValueError(error, written, place));
  };
};
