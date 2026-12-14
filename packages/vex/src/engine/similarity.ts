import type { Query } from '../schemas/query.schema.js';
import type { Filter } from '../schemas/filter.schema.js';
import { VexError } from '../errors.js';

export type SemanticFilter = Extract<Filter, { semantic: unknown }>;

// One inside an `exists` is left out: it asks about the subquery's rows.
export const semanticFiltersOn = (filter: Filter, column: string): SemanticFilter[] => {
  if ('semantic' in filter) return filter.semantic.field === column ? [filter] : [];
  if ('and' in filter) return filter.and.flatMap((sub) => semanticFiltersOn(sub, column));
  if ('or' in filter) return filter.or.flatMap((sub) => semanticFiltersOn(sub, column));
  if ('not' in filter) return semanticFiltersOn(filter.not, column);
  if ('optional' in filter) return semanticFiltersOn(filter.optional.then, column);
  return [];
};

const similarityColumns = (dsl: Query): string[] => {
  const expressions = [...Object.values(dsl.compute ?? {}), ...Object.values(dsl.aggregate ?? {}).flatMap((aggregate) => Object.values(aggregate ?? {}))];
  return [...new Set(expressions.flatMap((expression) => (typeof expression === 'object' && 'similarity' in expression ? [expression.similarity] : [])))];
};

/** Asked of the query as written: once its optional conditions are pruned, a
 *  filter that is switched off looks like one that was never there. */
export const assertSimilarities = (dsl: Query): void => {
  for (const column of similarityColumns(dsl)) {
    const filters = dsl.filter === undefined ? [] : semanticFiltersOn(dsl.filter, column);
    if (filters.length === 1) continue;
    throw new VexError(
      'invalid_dsl',
      `A \`similarity\` takes its text from exactly one \`semantic\` filter on its column in the same query, and "${column}" has ${filters.length === 0 ? 'none' : filters.length}. One inside an \`exists\` or a \`case\` does not count.`,
    );
  }
};
