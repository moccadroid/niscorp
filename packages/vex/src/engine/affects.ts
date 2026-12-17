import type { Row } from '../adapters/adapter.types.js';
import type { WriteResult } from '../mutations/engine.js';
import type { DatabaseSchema, WriteOp } from '../schemas/database.schema.js';
import type { Filter } from '../schemas/filter.schema.js';
import { isFieldPathShape } from '../schemas/identifier.schema.js';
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
  return '$scope' in value ? scope[value.$scope] : context[value.$context];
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

// A table the writes reached without writing it (`tablesChangedBy`) changed rows nobody saw.
export const mayChange = (writes: readonly WriteResult[], places: readonly Place[] | undefined, reached: readonly string[] = []): boolean =>
  places === undefined ||
  writes.some((write) => write.before === undefined) ||
  places.some(({ table, pins }) =>
    writes.every((write) => write.table !== table)
      ? reached.includes(table)
      : writes.some(
          (write) => write.table === table && write.rows.length > 0 && !pins.some((pin) => [...write.rows, ...(write.before ?? [])].every((row) => fails(row, pin))),
        ),
  );

// Besides the written tables: what their triggers and rules write (an insert
// that met a conflict fires the update triggers), the partitions, inheritance
// children and parents whose rows they share, and every table that references
// one deleted or updated where its foreign keys may pass that on (CASCADE or SET
// NULL changes rows vex never wrote, and a relation carries the reference but not
// its rule), each followed on through what that write sets off in turn.
export const tablesChangedBy = (writes: readonly WriteResult[], schema: DatabaseSchema | undefined): string[] => {
  const changed = new Set<string>();
  const reached = new Set<string>();
  const pending: [string, WriteOp][] = [];
  const reach = (table: string, op: WriteOp): void => {
    if (reached.has(`${table} ${op}`)) return;
    reached.add(`${table} ${op}`);
    changed.add(table);
    pending.push([table, op]);
  };
  const referencing = (table: string): string[] =>
    (schema?.entities.find((entity) => entity.name === table)?.relations ?? [])
      .filter((relation) => relation.type !== 'belongsTo')
      .map((relation) => relation.entity);
  for (const write of writes) {
    if (write.rows.length === 0) continue;
    reach(write.table, write.op);
    if (write.op === 'insert') reach(write.table, 'update');
  }
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [table, op] = next;
    const effects = schema?.effects?.[table];
    for (const set of effects?.triggered ?? []) if (set.on === op) for (const then of set.ops) reach(set.table, then);
    for (const other of effects?.sharesRowsWith ?? []) reach(other, op);
    const passesOn = op !== 'insert' && (effects === undefined || effects.spreads.includes(op));
    if (passesOn) for (const child of referencing(table)) for (const then of ['delete', 'update'] as const) reach(child, then);
  }
  return [...changed];
};
