import { PrismError } from '@niscorp/prism';
import { isObject } from './common';
import { RenderError, reportWithoutThrowing } from './errors';
import type { NovaError } from './errors';

type Report = (error: NovaError) => void;

type Within = { component: string; prop: string };

export type FailedValueReporter = (error: Error, written: Record<string, unknown>, within?: Within) => void;

const failedValueError = (error: Error, written: Record<string, unknown>, actionId: string | undefined, within: Within | undefined): RenderError => {
  const where = [
    ...(within === undefined ? [] : [`prop "${within.prop}"`, `component "${within.component}"`]),
    ...(actionId === undefined ? [] : [`action "${actionId}"`]),
  ].join(' of ');
  const prism = error instanceof PrismError ? { prism: error.code, op: error.context?.op, path: error.context?.path } : {};
  const message = `a $prism value failed to compute${where === '' ? '' : `, ${where}`}: ${error.message}`;
  return new RenderError(message, { actionId, ...within, ...prism, value: written }, { cause: error });
};

export const reportFailedValue =
  (onError: Report, actionId: string | undefined): FailedValueReporter =>
  (error, written, within) =>
    reportWithoutThrowing(onError, failedValueError(error, written, actionId, within));

// A shell draws the same value again and again. Keyed by the value as written, which lives as long as its definition,
// and by the code, because a value that fails before its data arrives can fail for another reason later.
export const withFailedValuesOnce = (onError: Report): Report => {
  const reported = new WeakMap<object, Set<unknown>>();
  return (error) => {
    const written = error.context?.['value'];
    if (isObject(written)) {
      const codes = reported.get(written) ?? new Set();
      const code = error.context?.['prism'];
      if (codes.has(code)) return;
      reported.set(written, codes.add(code));
    }
    onError(error);
  };
};
