import type { Row } from '../adapters/adapter.types.js';
import type { WriteResult } from '../mutations/engine.js';
import type { DatabaseSchema, WriteOp } from '../schemas/database.schema.js';
import type { Filter } from '../schemas/filter.schema.js';
import { isFieldPathShape } from '../schemas/identifier.schema.js';
import { bindAgo } from '../scope/ago.js';
import type { FieldOrValue } from '../schemas/value.schema.js';
import type { ResolvedExists, ResolvedFilter, ResolvedQuery } from './engine.types.js';

// A row changes what a read answers only where the read takes it in: in one of
// the places its table stands in the query. A place takes in no row that fails
// one of its `column = value` conditions, so a write whose rows all failed one
// in every place, before it and after it, changes nothing. Whatever is not known
// counts as a change.

export type Place<Value = string> = { table: string; pins: { column: string; type: string; value: Value }[] };

// Each is required: inside an `or` or a `not` a condition keeps no row out.
export const equalitiesOf = (filter: Filter | undefined): { path: string; value: FieldOrValue }[] => {
  if (filter === undefined) return [];
  if ('and' in filter) return filter.and.flatMap(equalitiesOf);
  if (!('eq' in filter)) return [];
  const [left, right] = filter.eq;
  if (isFieldPathShape(left)) return isFieldPathShape(right) ? [] : [{ path: left, value: right }];
  return isFieldPathShape(right) ? [{ path: right, value: left }] : [];
};

export const valueOf = (value: FieldOrValue | undefined, context: Record<string, unknown>, scope: Record<string, unknown>): unknown => {
  if (value === null || typeof value !== 'object') return value;
  return '$scope' in value ? bindAgo(scope[value.$scope]) : context[value.$context];
};

const placesAt = (level: Pick<ResolvedExists, 'sources' | 'joins' | 'filter' | 'aliasMap'>, schema: DatabaseSchema): Place<FieldOrValue>[] => {
  const pinned = (filter: ResolvedFilter | undefined): { alias: string; column: string; value: FieldOrValue }[] =>
    equalitiesOf(filter?.original).flatMap(({ path, value }) => {
      // As the compiler reads a path.
      const [alias, column] = level.aliasMap.get(path)?.split('.') ?? [filter?.resolvedPaths.get(path)?.alias, filter?.resolvedPaths.get(path)?.column];
      return alias === undefined || column === undefined ? [] : [{ alias, column, value }];
    });
  const conditions = [level.filter, ...level.joins.flatMap((join) => join.on ?? [])].flatMap(pinned);
  return level.sources.flatMap(({ alias, entity }) => {
    if (entity === undefined) return [];
    if (entity.view !== undefined) return entity.view.reads.map((table) => ({ table, pins: [] }));
    const pins = conditions.flatMap(({ alias: of, column, value }) => {
      const type = entity.fields.find((field) => field.name === column)?.type;
      return of !== alias || type === undefined || schema.effects?.[entity.name]?.loose.includes(column) === true ? [] : [{ column, type, value }];
    });
    return [{ table: entity.name, pins }];
  });
};

export const placesOf = (resolved: ResolvedQuery, schema: DatabaseSchema): Place<FieldOrValue>[] => [
  ...placesAt(resolved, schema),
  ...[...(resolved.existsMap?.values() ?? [])].flatMap((inside) => placesAt(inside, schema)),
  ...resolved.sources.flatMap(({ subquery }) => (subquery === undefined ? [] : placesOf(subquery, schema))),
];

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Two values of a type are equal in Postgres exactly when these texts are.
// `undefined`: a type, or a spelling, for which that is not known.
const TEXT_OF: Record<string, (value: unknown) => string | undefined> = {
  // Half of a surrogate pair is stored as another character.
  text: (value) => (typeof value === 'string' && !/\p{Surrogate}/u.test(value) ? value : undefined),
  uuid: (value) => (typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined),
  boolean: (value) => (typeof value === 'boolean' ? String(value) : undefined),
  integer: (value) => (/^(0|-?[1-9]\d*)$/.test(String(value)) ? String(value) : undefined),
};
TEXT_OF['smallint'] = TEXT_OF['integer'] as (value: unknown) => string | undefined;

const textOf = (type: string, value: unknown): string | undefined => TEXT_OF[type]?.(value);

export const bindPlaces = (places: readonly Place<FieldOrValue>[], context: Record<string, unknown>, scope: Record<string, unknown>): Place[] =>
  places.map(({ table, pins }) => ({
    table,
    pins: pins.flatMap(({ column, type, value }) => {
      const text = textOf(type, valueOf(value, context, scope));
      return text === undefined ? [] : [{ column, type, value: text }];
    }),
  }));

const fails = (row: Row, { column, type, value }: Place['pins'][number]): boolean => {
  if (!(column in row)) return false;
  if (row[column] === null) return true;
  const text = textOf(type, row[column]);
  return text !== undefined && text !== value;
};

export const mayChange = (writes: readonly WriteResult[], places: readonly Place[] | undefined): boolean =>
  places === undefined ||
  writes.some((write) => write.before === undefined) ||
  places.some(({ table, pins }) =>
    writes.some(
      (write) => write.table === table && write.rows.length > 0 && !pins.some((pin) => [...write.rows, ...(write.before ?? [])].every((row) => fails(row, pin))),
    ),
  );

// The tables the triggers of each write name, and, for the writes those make, the tables theirs name in turn. A trigger
// vex cannot read adds none: the database tells of what it wrote a moment later.
export const tablesTriggeredBy = (writes: readonly WriteResult[], schema: DatabaseSchema | undefined): string[] => {
  const reached = new Set<string>();
  const followed = new Set<string>();
  const pending: { table: string; ops: readonly WriteOp[] }[] = writes.filter((write) => write.rows.length > 0).map((write) => ({ table: write.table, ops: [write.op] }));
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const op of next.ops) {
      const named = schema?.effects?.[next.table]?.triggers?.[op];
      if (named === undefined || named === 'unknown') continue;
      for (const { table, writes } of named) {
        const key = `${table} ${writes.join()}`;
        if (followed.has(key)) continue;
        followed.add(key);
        reached.add(table);
        pending.push({ table, ops: writes });
      }
    }
  }
  return [...reached];
};

// A delete is taken to change every table that references its own,
// transitively: ON DELETE CASCADE or SET NULL changes rows vex never wrote,
// and a relation carries the reference but not its rule.
export const tablesChangedBy = (writes: readonly WriteResult[], schema: DatabaseSchema | undefined): string[] => {
  const changed = new Set<string>();
  const referencing = (table: string): string[] =>
    (schema?.entities.find((entity) => entity.name === table)?.relations ?? [])
      .filter((relation) => relation.type !== 'belongsTo')
      .map((relation) => relation.entity);
  for (const write of writes) {
    if (write.rows.length === 0) continue;
    changed.add(write.table);
    if (write.op !== 'delete') continue;
    const pending = [write.table];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      for (const table of referencing(next)) {
        if (changed.has(table)) continue;
        changed.add(table);
        pending.push(table);
      }
    }
  }
  return [...changed];
};
