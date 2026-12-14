import type { Row } from '../adapters/adapter.types.js';
import { equalitiesOf, valueOf } from '../engine/affects.js';
import type { DatabaseSchema } from '../schemas/database.schema.js';
import type { ResolvedMutation } from './schema.js';

type Given = { context: Record<string, unknown>; scope: Record<string, unknown>; schema: DatabaseSchema };

const pick = (row: Row, columns: readonly string[]): Row => Object.fromEntries(columns.flatMap((column) => (column in row ? [[column, row[column]]] : [])));

// What a statement says of the rows it answers with as they stood before it.
// `undefined`: it may have changed other rows than those.
export const rowsBefore = (m: ResolvedMutation, { context, scope, schema }: Given): ((written: Row[]) => Row[]) | undefined => {
  const effects = schema.effects?.[m.table];
  if (effects === undefined) return undefined;
  if (m.op === 'delete') return effects.spreads.includes('delete') ? undefined : (written) => written;
  if (m.op === 'update') {
    if (effects.spreads.includes('update')) return undefined;
    const before = Object.fromEntries(equalitiesOf(m.where).map(({ path, value }) => [path.slice(m.table.length + 1), valueOf(value, context, scope)]));
    return () => [before];
  }
  if (effects.spreads.includes('insert')) return undefined;
  const { values, onConflict } = m;
  const set = onConflict?.set;
  if (onConflict === undefined || set === undefined) return () => [];
  if (effects.spreads.includes('update')) return undefined;
  // The row that was there had the inserted values in the columns they conflict
  // on, and the answered row still has them where the update leaves them or sets
  // them the same. A column without a value is one the database works out.
  const unchanged = onConflict.target.filter(
    (column) =>
      column in values &&
      !effects.rewrites.update.includes(column) &&
      (!(column in set) || (!effects.rewrites.insert.includes(column) && JSON.stringify(set[column]) === JSON.stringify(values[column]))),
  );
  return (written) => written.map((row) => pick(row, unchanged));
};
