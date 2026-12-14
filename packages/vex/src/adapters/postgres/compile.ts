import type { ResolvedQuery } from '../../engine/engine.types.js';
import type { CompiledQuery, ParamSlot, ContextContract } from '../adapter.types.js';
import { compileFilter, compileCompute, embeddingParam, compileAggregate, compileJoinPairs, quoteIdent, sqlName, columnSql, tableSql } from './operators.js';
import { semanticFiltersOn } from '../../engine/similarity.js';
import { VexError } from '../../errors.js';
import type { CompilationContext } from './operators.js';

export const compileQuery = (resolved: ResolvedQuery, namespace?: string): CompiledQuery => {
  const paramSlots: ParamSlot[] = [];
  const sql = compileLevel(resolved, paramSlots, { value: 0 }, namespace);

  const contextContract: ContextContract = {};
  for (const slot of paramSlots) {
    contextContract[slot.key] = { type: slot.type, kind: slot.kind };
  }

  return { sql, paramSlots, contextContract };
};

const similarityNames = (resolved: ResolvedQuery): Set<string> =>
  new Set([
    ...resolved.computes.filter(({ expression }) => 'similarity' in expression),
    ...resolved.aggregates.filter(({ expression }) => Object.values(expression).some((of) => typeof of === 'object' && 'similarity' in of)),
  ].map(({ name }) => name));

// A subquery compiles into its parent's slots and counter, so each `$N` of the
// statement is numbered once.
const compileLevel = (resolved: ResolvedQuery, paramSlots: ParamSlot[], paramCounter: { value: number }, namespace: string | undefined): string => {
  const ctx: CompilationContext = {
    resolvedPaths: resolved.filter?.resolvedPaths ?? new Map(),
    aliasMap: resolved.aliasMap,
    paramSlots,
    paramCounter,
    embeddingParams: new Map(),
    ...(resolved.filter !== undefined ? { filter: resolved.filter.original } : {}),
    ...(resolved.existsMap !== undefined ? { existsMap: resolved.existsMap } : {}),
    ...(namespace !== undefined ? { namespace } : {}),
  };

  const sqlParts: string[] = [];

  const selectParts: string[] = [];

  if (resolved.distinct) {
    selectParts.push('DISTINCT');
  }

  const fieldColumns = resolved.fields.map((f) =>
    `${columnSql(f.alias, f.column)} AS ${quoteIdent(f.outputName)}`,
  );

  const computeColumns = resolved.computes.map((c) => {
    const expr = compileCompute(c.expression, ctx);
    return `${expr} AS ${quoteIdent(c.name)}`;
  });

  const aggregateColumns = resolved.aggregates.map((a) => {
    const expr = compileAggregate(a.expression, ctx);
    return `${expr} AS ${quoteIdent(a.name)}`;
  });

  const allColumns = [...fieldColumns, ...computeColumns, ...aggregateColumns];
  if (selectParts.length > 0) {
    sqlParts.push(`SELECT ${selectParts.join(' ')} ${allColumns.join(', ')}`);
  } else {
    sqlParts.push(`SELECT ${allColumns.join(', ')}`);
  }

  const firstSource = resolved.sources[0];
  if (firstSource !== undefined) {
    if (firstSource.subquery !== undefined) {
      sqlParts.push(`FROM (${compileLevel(firstSource.subquery, paramSlots, paramCounter, namespace)}) AS ${sqlName(firstSource.alias)}`);
    } else if (firstSource.table !== undefined) {
      sqlParts.push(`FROM ${tableSql(firstSource.table, namespace)} AS ${sqlName(firstSource.alias)}`);
    }
  }

  for (const join of resolved.joins) {
    const joinSource = resolved.sources.find((s) => s.alias === join.toAlias);
    if (joinSource !== undefined) {
      const keyword = join.kind === 'left' ? 'LEFT JOIN' : 'JOIN';
      const conditions = [
        ...compileJoinPairs(join),
        ...(join.on ?? []).map((extra) => compileFilter(extra.original, ctx)),
      ];
      const on = conditions.join(' AND ');
      if (joinSource.subquery !== undefined) {
        sqlParts.push(`${keyword} (${compileLevel(joinSource.subquery, paramSlots, paramCounter, namespace)}) AS ${sqlName(join.toAlias)} ON ${on}`);
      } else {
        sqlParts.push(`${keyword} ${tableSql(join.toTable, namespace)} AS ${sqlName(join.toAlias)} ON ${on}`);
      }
    }
  }

  // The cartesian product is intended: an entity source always gets an FK join
  // or the resolver throws, so only subquery sources land here.
  const joinedAliases = new Set(resolved.joins.map((j) => j.toAlias));
  for (const source of resolved.sources) {
    if (source.alias === firstSource?.alias || joinedAliases.has(source.alias)) continue;
    if (source.subquery !== undefined) {
      sqlParts.push(`CROSS JOIN (${compileLevel(source.subquery, paramSlots, paramCounter, namespace)}) AS ${sqlName(source.alias)}`);
    } else if (source.table !== undefined) {
      sqlParts.push(`CROSS JOIN ${tableSql(source.table, namespace)} AS ${sqlName(source.alias)}`);
    }
  }

  if (resolved.filter !== undefined) {
    const whereClause = compileFilter(resolved.filter.original, ctx);
    sqlParts.push(`WHERE ${whereClause}`);
  }

  if (resolved.groupBy.length > 0) {
    const groupByParts = resolved.groupBy.map((f) => columnSql(f.alias, f.column));
    sqlParts.push(`GROUP BY ${groupByParts.join(', ')}`);
  }

  const answersOneRow = resolved.aggregates.length > 0 && resolved.groupBy.length === 0;

  if (resolved.sort.length > 0) {
    const similarities = similarityNames(resolved);
    const orderByParts = resolved.sort.map((s) => {
      if (typeof s.field === 'string') {
        // Postgres sorts null first in DESC, ahead of the nearest row.
        const nulls = s.dir === 'desc' && similarities.has(s.field) ? ' NULLS LAST' : '';
        return `${quoteIdent(s.field)} ${s.dir === 'desc' ? 'DESC' : 'ASC'}${nulls}`;
      }
      return `${columnSql(s.field.alias, s.field.column)} ${s.dir === 'desc' ? 'DESC' : 'ASC'}`;
    });
    sqlParts.push(`ORDER BY ${orderByParts.join(', ')}`);
  } else if (resolved.semantic !== undefined && resolved.filter !== undefined && !answersOneRow) {
    const { field } = resolved.semantic;
    const [filter] = semanticFiltersOn(resolved.filter.original, field.path);
    if (filter !== undefined) sqlParts.push(`ORDER BY ${columnSql(field.alias, field.column)} <=> ${embeddingParam(filter, ctx)} ASC`);
  }

  if (resolved.limit !== undefined) {
    // The schema says a positive integer; a DSL that skipped the schema is held
    // to it here, because this is text, not a parameter.
    if (!Number.isInteger(resolved.limit) || resolved.limit < 1) {
      throw new VexError('invalid_dsl', `LIMIT must be a positive integer, not ${String(resolved.limit)}.`);
    }
    sqlParts.push(`LIMIT ${resolved.limit}`);
  }

  return sqlParts.join(' ');
};
