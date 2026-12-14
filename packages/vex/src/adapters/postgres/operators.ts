import type { Filter } from '../../schemas/filter.schema.js';
import type { ComputeExpression } from '../../schemas/compute.schema.js';
import type { AggregateExpression } from '../../schemas/aggregate.schema.js';
import type { FieldOrValue } from '../../schemas/value.schema.js';
import type { ParamSlot } from '../adapter.types.js';
import type { FieldSchema } from '../../schemas/database.schema.js';
import type { ResolvedExists, ResolvedJoin } from '../../engine/engine.types.js';
import { RESERVED_CONTEXT_KEYS } from '../../schemas/request.schema.js';
import { refuseOptional } from '../../engine/optional.js';
import { semanticFiltersOn } from '../../engine/similarity.js';
import type { SemanticFilter } from '../../engine/similarity.js';
import { VexError } from '../../errors.js';
import { isFieldPathShape } from '../../schemas/identifier.schema.js';

const assertNotReserved = (key: string): void => {
  if (RESERVED_CONTEXT_KEYS.has(key))
    throw new VexError(
      'invalid_dsl',
      `"${key}" is a reserved sort key (applied to ORDER BY); it cannot be bound as a parameter.`,
    );
};

type PathResolution = { alias: string; column: string; schema: FieldSchema };

type CompilationContext = {
  resolvedPaths: Map<string, PathResolution>;
  aliasMap: Map<string, string>;
  paramSlots: ParamSlot[];
  paramCounter: { value: number };
  existsMap?: Map<object, ResolvedExists>;
  filter?: Filter;
  embeddingParams?: Map<SemanticFilter, string>;
  namespace?: string;
};

// An authored string reaches SQL text only as a table, alias or column that
// resolved against the schema (`sqlName`), a quoted literal (`quoteLiteral`) or
// a quoted output name (`quoteIdent`). A request's values never do: they bind
// as parameters.
export const quoteLiteral = (s: string): string => {
  const doubled = s.replace(/'/g, "''");
  // With standard_conforming_strings off, a backslash in '…' is an escape, and
  // one before a doubled quote ends the string early. The E'' form escapes
  // backslashes explicitly, so the literal means the same under either setting.
  return s.includes('\\') ? `E'${doubled.replace(/\\/g, '\\\\')}'` : `'${doubled}'`;
};

export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

// The words Postgres refuses as a bare table or column name: its reserved
// keywords and those that can name a type or a function.
const RESERVED = new Set([
  'all', 'analyse', 'analyze', 'and', 'any', 'array', 'as', 'asc', 'asymmetric', 'authorization', 'binary', 'both', 'case', 'cast',
  'check', 'collate', 'collation', 'column', 'concurrently', 'constraint', 'create', 'cross', 'current_catalog', 'current_date',
  'current_role', 'current_schema', 'current_time', 'current_timestamp', 'current_user', 'default', 'deferrable', 'desc', 'distinct',
  'do', 'else', 'end', 'except', 'false', 'fetch', 'for', 'foreign', 'freeze', 'from', 'full', 'grant', 'group', 'having', 'ilike',
  'in', 'initially', 'inner', 'intersect', 'into', 'is', 'isnull', 'join', 'lateral', 'leading', 'left', 'like', 'limit', 'localtime',
  'localtimestamp', 'natural', 'not', 'notnull', 'null', 'offset', 'on', 'only', 'or', 'order', 'outer', 'overlaps', 'placing',
  'primary', 'references', 'returning', 'right', 'select', 'session_user', 'similar', 'some', 'symmetric', 'system_user', 'table',
  'tablesample', 'then', 'to', 'trailing', 'true', 'union', 'unique', 'user', 'using', 'variadic', 'verbose', 'when', 'where',
  'window', 'with',
]);
const LOWER_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

// Postgres folds a bare name to lower case, so a name is written bare only
// where it reads back as itself.
export const sqlName = (name: string): string => (LOWER_IDENTIFIER.test(name) && !RESERVED.has(name) ? name : quoteIdent(name));

export const columnSql = (qualifier: string, column: string): string => `${sqlName(qualifier)}.${sqlName(column)}`;

export const tableSql = (table: string, namespace: string | undefined): string =>
  namespace === undefined ? sqlName(table) : `${quoteIdent(namespace)}.${sqlName(table)}`;

// A number that is not finite has no SQL spelling: `NaN` would read as a name.
export const numberLiteral = (n: number): string => {
  if (!Number.isFinite(n)) throw new VexError('invalid_dsl', `${String(n)} is not a number SQL can hold.`);
  return String(n);
};

// An alias map value is `<alias>.<column>`, as the resolver writes it.
const columnOf = (path: string, ctx: CompilationContext): string => {
  const mapped = ctx.aliasMap.get(path);
  if (mapped !== undefined) {
    const dot = mapped.indexOf('.');
    return columnSql(mapped.slice(0, dot), mapped.slice(dot + 1));
  }
  const res = ctx.resolvedPaths.get(path);
  if (res !== undefined) return columnSql(res.alias, res.column);
  throw new VexError('invalid_dsl', `"${path}" is not a column this query reads.`);
};

const isFieldPath = isFieldPathShape;

const inferParamType = (path: string, resolvedPaths: Map<string, PathResolution>): ParamSlot['type'] => {
  const res = resolvedPaths.get(path);
  if (res === undefined) return 'string';
  const nt = res.schema.normalizedType;
  if (nt === 'number') return 'number';
  if (nt === 'boolean') return 'boolean';
  return 'string';
};

export const compileFieldOrValue = (
  fov: FieldOrValue,
  ctx: CompilationContext,
): string => {
  if (fov === null) return 'NULL';
  if (typeof fov === 'boolean') return fov ? 'TRUE' : 'FALSE';
  if (typeof fov === 'number') return numberLiteral(fov);

  if (typeof fov === 'string') {
    return isFieldPath(fov) ? columnOf(fov, ctx) : quoteLiteral(fov);
  }

  if (typeof fov === 'object' && fov !== null && '$context' in fov) {
    const key = fov.$context;
    assertNotReserved(key);
    ctx.paramCounter.value += 1;
    ctx.paramSlots.push({
      key,
      kind: 'context',
      type: inferParamType(key, ctx.resolvedPaths),
    });
    return `$${ctx.paramCounter.value}`;
  }

  if (typeof fov === 'object' && fov !== null && '$scope' in fov) {
    const key = fov.$scope;
    ctx.paramCounter.value += 1;
    ctx.paramSlots.push({
      key,
      kind: 'scope',
      type: inferParamType(key, ctx.resolvedPaths),
    });
    return `$${ctx.paramCounter.value}`;
  }

  return 'NULL';
};


export const compileJoinPairs = (join: ResolvedJoin): string[] =>
  join.fromColumns.map((column, i) => {
    const to = join.toColumns[i];
    if (to === undefined) {
      throw new VexError(
        'invalid_dsl',
        `The join from "${join.fromAlias}" to "${join.toAlias}" pairs "${column}" with no column.`,
      );
    }
    return `${columnSql(join.fromAlias, column)} = ${columnSql(join.toAlias, to)}`;
  });

const compileComparisonFilter = (
  op: string,
  pair: [FieldOrValue, FieldOrValue],
  ctx: CompilationContext,
): string => {
  const left = compileFieldOrValue(pair[0], ctx);
  const right = compileFieldOrValue(pair[1], ctx);
  return `${left} ${op} ${right}`;
};

// One parameter per filter, not per column: two conditions on a column may ask
// for two texts.
export const embeddingParam = (filter: SemanticFilter, ctx: CompilationContext): string => {
  const bound = ctx.embeddingParams?.get(filter);
  if (bound !== undefined) return bound;

  const { field, query: queryRef } = filter.semantic;
  if ('$context' in queryRef) assertNotReserved(queryRef.$context);

  const dimensions = ctx.resolvedPaths.get(field)?.schema.vectorDimensions;

  ctx.paramCounter.value += 1;
  ctx.paramSlots.push(
    '$context' in queryRef
      ? { key: queryRef.$context, kind: 'semantic', type: 'string', dimensions }
      : { key: queryRef.$scope, kind: 'scope', type: 'string', dimensions, embed: true },
  );
  const paramRef = `$${ctx.paramCounter.value}`;
  ctx.embeddingParams?.set(filter, paramRef);
  return paramRef;
};

export const compileFilter = (
  filter: Filter,
  ctx: CompilationContext,
): string => {
  // EXISTS compiles inline, into the parent's own parameter counter and slot
  // list, so its `$N` never need renumbering.
  if ('exists' in filter) {
    const resolved = ctx.existsMap?.get(filter.exists);
    if (resolved === undefined) throw new VexError('invalid_dsl', 'An "exists" filter was not resolved. It must appear in a query\'s own filter.');

    const inner: CompilationContext = {
      ...ctx,
      resolvedPaths: resolved.filter?.resolvedPaths ?? ctx.resolvedPaths,
      // Inner over outer: an outer path, the correlation, still resolves.
      aliasMap: new Map([...ctx.aliasMap, ...resolved.aliasMap]),
    };

    const parts: string[] = ['SELECT 1'];
    const first = resolved.sources[0];
    if (first?.table !== undefined) parts.push(`FROM ${tableSql(first.table, ctx.namespace)} AS ${sqlName(first.alias)}`);
    for (const join of resolved.joins) {
      const source = resolved.sources.find((s) => s.alias === join.toAlias);
      if (source?.table === undefined) continue;
      const keyword = join.kind === 'left' ? 'LEFT JOIN' : 'JOIN';
      const conditions = [
        ...compileJoinPairs(join),
        ...(join.on ?? []).map((extra) => compileFilter(extra.original, inner)),
      ];
      parts.push(`${keyword} ${tableSql(source.table, ctx.namespace)} AS ${sqlName(join.toAlias)} ON ${conditions.join(' AND ')}`);
    }
    if (resolved.filter !== undefined) parts.push(`WHERE ${compileFilter(resolved.filter.original, inner)}`);

    return `EXISTS (${parts.join(' ')})`;
  }

  if ('eq' in filter) return compileComparisonFilter('=', filter.eq, ctx);
  if ('neq' in filter) return compileComparisonFilter('<>', filter.neq, ctx);
  if ('gt' in filter) return compileComparisonFilter('>', filter.gt, ctx);
  if ('gte' in filter) return compileComparisonFilter('>=', filter.gte, ctx);
  if ('lt' in filter) return compileComparisonFilter('<', filter.lt, ctx);
  if ('lte' in filter) return compileComparisonFilter('<=', filter.lte, ctx);

  if ('in' in filter) {
    const col = columnOf(filter.in[0], ctx);
    const target = filter.in[1];

    if (Array.isArray(target)) {
      const values = target.map((v) => compileFieldOrValue(v, ctx));
      return `${col} IN (${values.join(', ')})`;
    }

    if ('$context' in target) {
      assertNotReserved(target.$context);
      ctx.paramCounter.value += 1;
      ctx.paramSlots.push({ key: target.$context, kind: 'context', type: 'string[]' });
      return `${col} = ANY($${ctx.paramCounter.value})`;
    }
    if ('$scope' in target) {
      ctx.paramCounter.value += 1;
      ctx.paramSlots.push({ key: target.$scope, kind: 'scope', type: 'string[]' });
      return `${col} = ANY($${ctx.paramCounter.value})`;
    }

    return `${col} IN ()`;
  }

  if ('notIn' in filter) {
    const col = columnOf(filter.notIn[0], ctx);
    const target = filter.notIn[1];

    if (Array.isArray(target)) {
      const values = target.map((v) => compileFieldOrValue(v, ctx));
      return `${col} NOT IN (${values.join(', ')})`;
    }

    if ('$context' in target) {
      assertNotReserved(target.$context);
      ctx.paramCounter.value += 1;
      ctx.paramSlots.push({ key: target.$context, kind: 'context', type: 'string[]' });
      return `${col} <> ALL($${ctx.paramCounter.value})`;
    }
    if ('$scope' in target) {
      ctx.paramCounter.value += 1;
      ctx.paramSlots.push({ key: target.$scope, kind: 'scope', type: 'string[]' });
      return `${col} <> ALL($${ctx.paramCounter.value})`;
    }

    return `${col} NOT IN ()`;
  }

  if ('like' in filter) {
    const col = columnOf(filter.like[0], ctx);
    const pattern = compileFieldOrValue(filter.like[1], ctx);
    return `${col} LIKE ${pattern}`;
  }

  if ('ilike' in filter) {
    const col = columnOf(filter.ilike[0], ctx);
    const pattern = compileFieldOrValue(filter.ilike[1], ctx);
    return `${col} ILIKE ${pattern}`;
  }

  if ('isNull' in filter) {
    return `${columnOf(filter.isNull, ctx)} IS NULL`;
  }

  if ('isNotNull' in filter) {
    return `${columnOf(filter.isNotNull, ctx)} IS NOT NULL`;
  }

  if ('and' in filter) {
    const parts = filter.and.map((sub) => compileFilter(sub, ctx));
    return `(${parts.join(' AND ')})`;
  }

  if ('or' in filter) {
    const parts = filter.or.map((sub) => compileFilter(sub, ctx));
    return `(${parts.join(' OR ')})`;
  }

  if ('not' in filter) {
    const inner = compileFilter(filter.not, ctx);
    return `NOT (${inner})`;
  }

  if ('semantic' in filter) {
    // pgvector's `<=>` is cosine distance.
    const col = columnOf(filter.semantic.field, ctx);
    const paramRef = embeddingParam(filter, ctx);
    const minScore = numberLiteral(filter.semantic.minScore ?? 0);
    return `1 - (${col} <=> ${paramRef}) >= ${minScore}`;
  }

  if ('fuzzy' in filter) {
    const col = columnOf(filter.fuzzy.field, ctx);

    const queryRef = filter.fuzzy.query;
    const key = '$context' in queryRef ? queryRef.$context : queryRef.$scope;
    const kind = '$context' in queryRef ? 'context' as const : 'scope' as const;
    if ('$context' in queryRef) assertNotReserved(queryRef.$context);

    ctx.paramCounter.value += 1;
    ctx.paramSlots.push({ key, kind, type: 'string' });

    const paramRef = `$${ctx.paramCounter.value}`;
    const maxDistance = filter.fuzzy.maxDistance;

    if (maxDistance !== undefined) {
      return `levenshtein(${col}, ${paramRef}) <= ${numberLiteral(maxDistance)}`;
    }
    // `%` is pg_trgm's similarity operator.
    return `${col} % ${paramRef}`;
  }

  // Refused by name because the fallthrough below is `TRUE`.
  if ('optional' in filter) refuseOptional('SQL compilation');

  // Unreachable for a validated filter.
  return 'TRUE';
};

export const compileCompute = (
  expr: ComputeExpression,
  ctx: CompilationContext,
): string => {
  if ('add' in expr) {
    const a = compileFieldOrValue(expr.add[0], ctx);
    const b = compileFieldOrValue(expr.add[1], ctx);
    return `(${a} + ${b})`;
  }

  if ('subtract' in expr) {
    const a = compileFieldOrValue(expr.subtract[0], ctx);
    const b = compileFieldOrValue(expr.subtract[1], ctx);
    return `(${a} - ${b})`;
  }

  if ('multiply' in expr) {
    const a = compileFieldOrValue(expr.multiply[0], ctx);
    const b = compileFieldOrValue(expr.multiply[1], ctx);
    return `(${a} * ${b})`;
  }

  if ('divide' in expr) {
    const a = compileFieldOrValue(expr.divide[0], ctx);
    const b = compileFieldOrValue(expr.divide[1], ctx);
    return `(${a} / ${b})`;
  }

  if ('concat' in expr) {
    const parts = expr.concat.map((v) => compileFieldOrValue(v, ctx));
    return `(${parts.join(' || ')})`;
  }

  if ('coalesce' in expr) {
    const parts = expr.coalesce.map((v) => compileFieldOrValue(v, ctx));
    return `COALESCE(${parts.join(', ')})`;
  }

  if ('case' in expr) {
    const whenClauses = expr.case.when.map((w) => {
      const cond = compileFilter(w.condition, ctx);
      const val = compileFieldOrValue(w.then, ctx);
      return `WHEN ${cond} THEN ${val}`;
    });
    const elseVal = compileFieldOrValue(expr.case.else, ctx);
    return `CASE ${whenClauses.join(' ')} ELSE ${elseVal} END`;
  }

  if ('similarity' in expr) {
    const [filter] = ctx.filter === undefined ? [] : semanticFiltersOn(ctx.filter, expr.similarity);
    if (filter === undefined) return 'NULL::float8';
    // The distance to an embedding of zeros is NaN, which Postgres ranks above every number.
    return `NULLIF(1 - (${columnOf(expr.similarity, ctx)} <=> ${embeddingParam(filter, ctx)}), 'NaN')`;
  }

  return 'NULL';
};

const aggArg = (arg: string | ComputeExpression, ctx: CompilationContext): string =>
  typeof arg === 'string' ? columnOf(arg, ctx) : compileCompute(arg, ctx);

export const compileAggregate = (
  expr: AggregateExpression,
  ctx: CompilationContext,
): string => {
  if ('count' in expr) {
    if (expr.count === '*') return 'COUNT(*)';
    return `COUNT(${columnOf(expr.count, ctx)})`;
  }
  if ('countDistinct' in expr) return `COUNT(DISTINCT ${columnOf(expr.countDistinct, ctx)})`;
  if ('sum' in expr) return `SUM(${aggArg(expr.sum, ctx)})`;
  if ('avg' in expr) return `AVG(${aggArg(expr.avg, ctx)})`;
  if ('min' in expr) return `MIN(${aggArg(expr.min, ctx)})`;
  if ('max' in expr) return `MAX(${aggArg(expr.max, ctx)})`;
  return 'NULL';
};

export type { CompilationContext };
