import type { Row } from '../adapters/adapter.types.js';
import type { DatabaseSchema } from '../schemas/database.schema.js';
import type { Filter } from '../schemas/filter.schema.js';
import { isFieldPathShape } from '../schemas/identifier.schema.js';
import type { Query } from '../schemas/query.schema.js';
import { spanOf } from '../scope/ago.js';
import type { ScopeValues } from '../scope/scope.types.js';

// A read whose filter keeps rows newer than `ago(span)` answers the same until its oldest row is `span` old, or a
// write: it is read again then, not at each minute. Its rows carry the window's column under `column`.
export type Window = { key: string; span: number; path: string; column: string };

const TIMESTAMPTZ = new Set(['timestamptz', 'timestamp with time zone']);

const conditionsOf = (filter: Filter | undefined): Filter[] => (filter === undefined ? [] : 'and' in filter ? filter.and : [filter]);

const isTimestamptz = (path: string, dsl: Query, schema: DatabaseSchema): boolean => {
  const [entity, column] = path.split('.');
  if (!dsl.from.includes(entity ?? '')) return false;
  const type = schema.entities.find((candidate) => candidate.name === entity)?.fields.find((field) => field.name === column)?.type;
  return type !== undefined && TIMESTAMPTZ.has(type.toLowerCase());
};

// Each `gt` or `gte` of a column of the read's own tables against an `ago` scope value, in the filter's top-level
// `and` or as the whole filter. Where the read groups, aggregates or drops duplicates, none.
export const windowsOf = (dsl: Query, scope: ScopeValues, schema: DatabaseSchema | undefined): Window[] => {
  if (schema === undefined || dsl.aggregate !== undefined || dsl.groupBy !== undefined || dsl.distinct === true) return [];
  return conditionsOf(dsl.filter).flatMap((condition, i) => {
    const pair = 'gt' in condition ? condition.gt : 'gte' in condition ? condition.gte : undefined;
    if (pair === undefined) return [];
    const [path, bound] = pair;
    if (typeof path !== 'string' || !isFieldPathShape(path) || typeof bound !== 'object' || bound === null || !('$scope' in bound)) return [];
    const span = spanOf(scope[bound.$scope]);
    return span !== undefined && isTimestamptz(path, dsl, schema) ? [{ key: bound.$scope, span, path, column: `vex_window_${i}` }] : [];
  });
};

export const withWindowColumns = (dsl: Query, windows: readonly Window[]): Query =>
  windows.length === 0 ? dsl : { ...dsl, fields: [...(dsl.fields ?? []), ...windows.map(({ path, column }) => ({ field: path, as: column }))] };

// A window stays one only where its scope value is bound nowhere else in the statement: not in an `or`, a join, a row
// rule.
export const keptWindows = (windows: readonly Window[], slots: readonly { kind: string; key: string }[]): Window[] =>
  windows.filter(({ key }) => slots.filter((slot) => slot.kind === 'scope' && slot.key === key).length === windows.filter((window) => window.key === key).length);

const POSTGRES_TIME = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]\d\d(?::?\d\d)?)?$/;

const timeOf = (value: unknown): number | undefined => {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== 'string') return undefined;
  const parts = POSTGRES_TIME.exec(value);
  if (parts === null) return undefined;
  const [, day, clock, fraction = '', zone = 'Z'] = parts;
  const offset = zone === 'Z' ? zone : zone.length === 3 ? `${zone}:00` : zone.includes(':') ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const at = Date.parse(`${day}T${clock}${fraction.slice(0, 4)}${offset}`);
  return Number.isNaN(at) ? undefined : at;
};

// When the oldest row leaves its window, 1 ms past it: the column is finer than a millisecond.
export const windowEnd = (windows: readonly Window[], rows: readonly Row[]): number | undefined => {
  let end: number | undefined;
  for (const { span, column } of windows) {
    for (const row of rows) {
      const at = timeOf(row[column]);
      if (at !== undefined) end = Math.min(end ?? Infinity, at + span + 1);
    }
  }
  return end;
};

export const withoutWindowColumns = (rows: Row[], windows: readonly Window[]): Row[] =>
  windows.length === 0 ? rows : rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => !windows.some(({ column }) => column === name))));
