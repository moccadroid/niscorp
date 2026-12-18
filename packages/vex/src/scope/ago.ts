import type { ScopeValues } from './scope.types.js';

/** "Now minus `span` milliseconds", taken at the moment the rows are read. */
export type Ago = { readonly toJSON: () => { ago: number } };

const spans = new WeakMap<object, number>();

export const ago = (span: number): Ago => {
  const value: Ago = Object.freeze({ toJSON: () => ({ ago: span }) });
  spans.set(value, span);
  return value;
};

export const spanOf = (value: unknown): number | undefined => (typeof value === 'object' && value !== null ? spans.get(value) : undefined);

export const momentOf = (span: number, at: number): string => new Date(at - span).toISOString();

const momentOr = (value: unknown, at: number): unknown => {
  const span = spanOf(value);
  return span === undefined ? value : momentOf(span, at);
};

export const atMoment = (scope: ScopeValues, at: number): ScopeValues =>
  Object.values(scope).some((value) => spanOf(value) !== undefined) ? Object.fromEntries(Object.entries(scope).map(([key, value]) => [key, momentOr(value, at)])) : scope;

export const bindAgo = (value: unknown): unknown => momentOr(value, Date.now());

export const checkAgo = (scope: ScopeValues): void => {
  for (const [key, value] of Object.entries(scope)) {
    const span = spanOf(value);
    if (span !== undefined && !(Number.isInteger(span) && span > 0)) {
      throw new TypeError(`The scope value "${key}" is ago(${String(span)}): ago takes a whole number of milliseconds above 0.`);
    }
  }
};

/** The scope with each `ago` value as its moment at `at`: for what reads the values themselves. */
export const scopeAt = (scope: ScopeValues, at: number): ScopeValues => {
  checkAgo(scope);
  return atMoment(scope, at);
};
