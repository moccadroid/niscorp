import type { ChangeListener, QueryEngine, QueryEngineConfig, ExecuteOptions, GenerationCaller } from '../types.js';
import type { DatabaseSchema } from '../schemas/database.schema.js';
import type { Query } from '../schemas/query.schema.js';
import type { QueryRequest, QueryResponse } from '../schemas/request.schema.js';
import type { CompiledQuery } from '../adapters/adapter.types.js';
import type { TestResult, AnalysisConfig } from './engine.types.js';
import type { ScopeValues, ScopePolicy } from '../scope/scope.types.js';
import type { CacheBackend, CacheEntry, OkCacheEntry } from '../cache/cache.types.js';
import { z } from 'zod';
import { QueryRequestSchema, dropNullIntentAndFingerprint } from '../schemas/request.schema.js';
import { QuerySchema } from '../schemas/query.schema.js';
import { discoverEntities } from '../scope/discover.js';
import { checkScope, scopeResolved, canReadTable } from '../scope/apply.js';
import { behaviorColumns, scopeBindings } from '../scope/grants.js';
import { resolve } from './resolver.js';
import { analyze } from './analyzer.js';
import { executeQuery, buildContextContract, findMissingContext, requireScope } from './executor.js';
import { pruneOptional, presenceOf, presenceSignature, optionalKeysOf } from './optional.js';
import { createMemoryCache } from '../cache/memory.js';
import { computeSchemaFingerprint, computeRequestHash, computePolicyKey, mintFingerprint } from '../cache/hash.js';
import { isEntryFresh, isTouchDue, fireAndForget, touchEntry } from '../cache/util.js';
import { buildValidationContext, resolveParams } from '../utils/context.js';
import { canonicalHash } from '../utils/canonical.js';
import { createLiveRows } from './live.js';
import { createChangeFeed } from './changes.js';
import type { ChangeFeed } from './changes.js';
import type { WriteResult } from '../mutations/engine.js';
import { bindPlaces, mayChange, placesOf, tablesTriggeredBy } from './affects.js';
import type { Place } from './affects.js';
import type { FieldOrValue } from '../schemas/value.schema.js';
import { viewMisfits } from './views.js';
import { keptWindows, windowEnd, windowsOf, withWindowColumns, withoutWindowColumns } from './window.js';
import { atMoment, bindAgo, checkAgo, spanOf } from '../scope/ago.js';
import { UpgradedColumnsSchema, columnUpgrades, mistypedColumns, unknownKinds, upgradeRows } from './upgraded-columns.js';
import type { ColumnUpgrade, UpgradedRows } from './upgraded-columns.js';
import type { RowsReading } from './live.js';
import type { Refresh } from '../cache/cache.types.js';
import type { Row } from '../adapters/adapter.types.js';
import { VexError, isVexError } from '../errors.js';
import { depthRefusal, exceedsDepth } from '@niscorp/strata';
import type { CompiledIr, JsonObject, JsonValue } from '@niscorp/prism';
import { execute as executePrism } from '@niscorp/prism';

// `sortBy` is the caller's and becomes SQL text: resolve() refuses it unless
// it names a column of a `from` entity or one of the query's computes or
// aggregates.
export const applySortContext = (dsl: Query, context: Record<string, unknown>): Query => {
  const sortBy = context['sortBy'];
  if (typeof sortBy !== 'string' || sortBy === '') return dsl;
  const dir: 'asc' | 'desc' = context['sortDir'] === 'desc' ? 'desc' : 'asc';
  // The entry's own sort keys stay behind the caller's column as tiebreakers:
  // a keyset page needs a total order.
  const tiebreakers = (dsl.sort ?? []).filter((entry) => entry.field !== sortBy);
  return { ...dsl, sort: [{ field: sortBy, dir }, ...tiebreakers] };
};

type PipelineResult = {
  places: Place<FieldOrValue>[];
  compiled: CompiledQuery;
  warnings: string[];
  upgrades: ColumnUpgrade[];
  engineLimit?: number;
};

type ReactiveAnswer = { result: JsonValue; upgraded: string[]; meta: QueryResponse['meta'] };

const DEFAULT_MAX_NESTING_DEPTH = 2;
const DEFAULT_LIMIT = 100;
const DEFAULT_MAX_LIMIT = 1000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;
const DEFAULT_UNSATISFIABLE_TTL_MS = 300_000;
const DEFAULT_MAX_PRESENCE_VARIANTS = 32;
// What the engine notes per fingerprint is only for its warnings, and a
// fingerprint is minted for every generated query: past this many
// fingerprints, the one noted first is forgotten.
const REMEMBERED_FINGERPRINTS = 1024;

// A write reaches a reactive read through the tables it names, and a view is
// named by no write: the read follows the tables under it.
const followedTables = (entities: Iterable<string>, schema: DatabaseSchema): string[] => [
  ...new Set([...entities].flatMap((name) => [name, ...(schema.entities.find((e) => e.name === name)?.view?.reads ?? [])])),
];

type Watcher = { tables: readonly string[]; listener: ChangeListener; heard: boolean | undefined };

// The database tells of this engine's writes too. Their transactions are noted when their answer arrives, which can
// come a little after the database's word, so that word is weighed this much later; and kept this long.
const OWN_WRITE_ANSWERED_MS = 10;
const OWN_WRITE_KEPT_MS = 60_000;

const unref = (timer: ReturnType<typeof setTimeout>): void => {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') timer.unref();
};

const forgetOldest = (noted: Map<string, unknown> | Set<string>): void => {
  if (noted.size <= REMEMBERED_FINGERPRINTS) return;
  const oldest = noted.keys().next();
  if (oldest.done !== true) noted.delete(oldest.value);
};

export const createQueryEngine = (engineConfig: QueryEngineConfig): QueryEngine => {
  const { adapter, scope: scopePolicy, generateDsl, mapToShape, embed, behaviors, upgrader } = engineConfig;
  const parsedColumns = UpgradedColumnsSchema.safeParse(engineConfig.upgradedColumns ?? {});
  if (!parsedColumns.success) throw new VexError('invalid_request', `The engine's upgradedColumns do not parse: ${parsedColumns.error.message}`);
  const upgradedColumns = parsedColumns.data;
  if (engineConfig.upgradedColumns !== undefined && upgrader === undefined) {
    throw new VexError('invalid_request', "The engine was given `upgradedColumns` and no `upgrader`: hand it strata's `createUpgrader(grammars, { transform: evaluate })`.");
  }
  const unknown = upgrader === undefined ? [] : unknownKinds(upgradedColumns, upgrader);
  if (unknown.length > 0) {
    throw new VexError('invalid_request', `The upgradedColumns name what the upgrader's grammars do not declare: ${unknown.join('; ')}. Fix the name, or give the upgrader that grammar.`);
  }
  const upgradeOf = (stored: Row[], upgrades: readonly ColumnUpgrade[]): UpgradedRows =>
    upgrader === undefined ? { rows: stored, warnings: [] } : upgradeRows(stored, upgrades, upgrader.upgrade);
  const emit = engineConfig.onEvent ?? (() => {});
  const maxNestingDepth = engineConfig.config?.maxNestingDepth ?? DEFAULT_MAX_NESTING_DEPTH;
  const defaultLimit = engineConfig.config?.defaultLimit ?? DEFAULT_LIMIT;
  const maxLimit = engineConfig.config?.maxLimit ?? DEFAULT_MAX_LIMIT;
  const capAuthored = engineConfig.config?.capAuthored ?? false;
  const rejectCartesianProducts = engineConfig.config?.rejectCartesianProducts ?? true;
  const warnUnindexedFilters = engineConfig.config?.warnUnindexedFilters ?? true;
  const rejectUnindexedFilters = engineConfig.config?.rejectUnindexedFilters ?? false;
  const unsatisfiableTtlMs = engineConfig.config?.unsatisfiableTtlMs ?? DEFAULT_UNSATISFIABLE_TTL_MS;

  const analysisConfig: AnalysisConfig = {
    maxNestingDepth,
    rejectCartesianProducts,
    warnUnindexedFilters,
    rejectUnindexedFilters,
  };

  const live = createLiveRows(engineConfig.rows, emit, Date.now, adapter.changes !== undefined);
  const own = new Map<string, { tables: Set<string>; at: number }>();
  const noteOwn = (writes: readonly WriteResult[], triggered: readonly string[]): void => {
    const at = Date.now();
    for (const [transaction, noted] of own) {
      if (at - noted.at < OWN_WRITE_KEPT_MS) break;
      own.delete(transaction);
    }
    for (const { transaction, table } of writes) {
      if (transaction === undefined) continue;
      const noted = own.get(transaction) ?? { tables: new Set<string>(), at };
      own.set(transaction, noted);
      noted.tables.add(table);
      for (const other of triggered) noted.tables.add(other);
    }
  };
  const sharing = (table: string): readonly string[] => cachedSchema?.effects?.[table]?.sharesRowsWith ?? [];
  // What this engine wrote itself was weighed row by row when its answer arrived (`mayChange`): the rest of what the
  // transaction wrote, and every write of anybody else, has each followed read of its tables read again.
  const changed = (tables: readonly string[], transaction?: string): void => {
    tellWatchers(tables);
    const weigh = (): void => {
      const reached = new Set(tables.flatMap((table) => [table, ...sharing(table)]));
      for (const table of (transaction === undefined ? undefined : own.get(transaction)?.tables) ?? []) reached.delete(table);
      if (reached.size > 0) live.invalidate([...reached]);
    };
    if (transaction === undefined) weigh();
    else unref(setTimeout(weigh, OWN_WRITE_ANSWERED_MS));
  };
  let feed: ChangeFeed | undefined;
  let rowsStopped = false;
  let feedHeard: boolean | undefined;
  const watchers = new Set<Watcher>();
  // Heard only where the database tells of every table watched: of one it does not, a change would go unheard.
  const heardBy = (watcher: Watcher): boolean => feedHeard === true && watcher.tables.every((table) => cachedSchema?.effects?.[table]?.told === true);
  const tellHeard = (watcher: Watcher): void => {
    const heard = heardBy(watcher);
    if (watcher.heard === heard) return;
    watcher.heard = heard;
    watcher.listener.hearing(heard);
  };
  const tellWatchers = (tables: readonly string[]): void => {
    if (watchers.size === 0) return;
    const reached = new Set(tables.flatMap((table) => [table, ...sharing(table)]));
    for (const watcher of watchers) {
      const hit = watcher.tables.filter((table) => reached.has(table));
      if (hit.length > 0) watcher.listener.changed(hit);
    }
  };
  // Begun before the first followed read is fetched, so an engine that follows nothing keeps no connection.
  const hearChanges = async (): Promise<void> => {
    if (adapter.changes === undefined || rowsStopped) return;
    if (feed !== undefined) return feed.start();
    feed = createChangeFeed({
      source: adapter.changes,
      followed: () => {
        const effects = cachedSchema?.effects ?? {};
        return [...new Set(live.followed().flatMap((table) => [table, ...sharing(table)]))].filter((table) => effects[table] !== undefined);
      },
      tells: (table) => cachedSchema?.effects?.[table]?.told === true,
      changed,
      // A link opened again tells each watcher it is heard, which is its look at everything.
      allChanged: (told) => {
        live.invalidate(live.tables());
        if (told === true) for (const watcher of watchers) if (watcher.heard === true) watcher.listener.changed(watcher.tables);
      },
      heard: (heard) => {
        feedHeard = heard;
        for (const watcher of watchers) tellHeard(watcher);
      },
      ...(engineConfig.rows?.changes !== undefined ? { config: engineConfig.rows.changes } : {}),
    });
    await feed.start();
    if (feed.hearing()) {
      const untold = (cachedSchema?.entities ?? []).filter((entity) => entity.view === undefined && cachedSchema?.effects?.[entity.name]?.told === false);
      if (untold.length > 0) {
        console.warn(
          `[vex] ${untold.length} table${untold.length === 1 ? '' : 's'} the database does not tell of (${untold.map((entity) => entity.name).join(', ')}): ` +
            "a change made outside this engine shows within a minute. vex's `installChangeTriggers` makes the database tell.",
        );
      }
    }
  };

  let cachedSchema: DatabaseSchema | undefined;
  const warnedUnread = new Set<string>();
  let cachedFingerprint: string | undefined;
  const cache: CacheBackend = engineConfig.cache ?? createMemoryCache();

  const variantsSeen = new Map<string, Set<string>>();
  const maxPresenceVariants = engineConfig.config?.maxPresenceVariants ?? DEFAULT_MAX_PRESENCE_VARIANTS;

  const noteVariant = (fingerprint: string | undefined, signature: string, warnings: string[]): void => {
    if (fingerprint === undefined || signature === '') return;
    let seen = variantsSeen.get(fingerprint);
    if (seen === undefined) {
      seen = new Set<string>();
      variantsSeen.set(fingerprint, seen);
      forgetOldest(variantsSeen);
    }
    if (seen.has(signature)) return;
    seen.add(signature);
    if (seen.size > maxPresenceVariants) {
      warnings.push(
        `"${fingerprint}" has now compiled ${seen.size} distinct optional-key combinations (limit ${maxPresenceVariants}). An entry answering this many shapes is closer to a query builder than to a question — consider splitting it.`,
      );
    }
  };

  const inFlight = new Map<string, Promise<Query>>();

  const introspect = async (): Promise<DatabaseSchema> => {
    const entities = engineConfig.config?.entities;
    const views = engineConfig.config?.views ?? [];
    const viewExtensions = engineConfig.config?.viewExtensions ?? [];
    const options = entities === undefined && views.length === 0
      ? undefined
      : { ...(entities !== undefined ? { entities } : {}), ...(views.length > 0 ? { views, viewExtensions } : {}) };
    const schema = await adapter.introspect(options);
    const notViews = viewMisfits(views, schema);
    if (notViews.length > 0) {
      throw new VexError('execution_error', `The views listed cannot be read: ${notViews.join('; ')}. A listed view reads tables of the schema vex reads, through views of it, and calls no function but Postgres's own or one of an extension in \`viewExtensions\`.`);
    }
    const readLimit = engineConfig.config?.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
    if (adapter.limitReads !== undefined && (await adapter.limitReads(readLimit)) === 'unenforced' && readLimit > 0) {
      console.warn(`[vex] reads are not bounded: this database cannot enforce statement_timeout (${readLimit}ms asked). Fine for development; production wants Postgres.`);
    }
    if (behaviors !== undefined) {
      const missing = behaviorColumns(behaviors).filter(({ entity, field }) => !schema.entities.some((e) => e.name === entity && e.fields.some((f) => f.name === field)));
      if (missing.length > 0) {
        throw new VexError('execution_error', `The behaviors name columns the database does not have: ${missing.map((m) => `${m.entity}.${m.field}`).join(', ')}.`);
      }
    }
    const mistyped = mistypedColumns(upgradedColumns, schema);
    if (mistyped.length > 0) {
      throw new VexError('execution_error', `The upgradedColumns do not fit the database: ${mistyped.join('; ')}. Fix the name, or add the column in a migration.`);
    }
    cachedSchema = schema;
    cachedFingerprint = computeSchemaFingerprint(schema);
    const unread = schema.entities
      .filter((entity) => !warnedUnread.has(entity.name) && Object.values(schema.effects?.[entity.name]?.triggers ?? {}).includes('unknown'))
      .map((entity) => entity.name);
    if (adapter.changes !== undefined && unread.length > 0) {
      console.warn(
        `[vex] vex cannot read what a trigger on ${unread.join(', ')} writes (its body is not plain plpgsql, or it runs text as SQL, opens a DO block, uses COPY or CREATE, or calls a function, procedure or view outside pg_catalog): ` +
          'a read straight after a write there shows it once the database tells of it, or within a minute where it does not, not at once.',
      );
      for (const table of unread) warnedUnread.add(table);
    }
    for (const watcher of watchers) if (watcher.heard !== undefined) tellHeard(watcher);
    return schema;
  };

  const ensureSchema = (): DatabaseSchema => {
    if (cachedSchema === undefined) {
      throw new VexError(
        'execution_error',
        'Database schema not loaded. Call introspect() first.',
      );
    }
    return cachedSchema;
  };

  // The policy applies on every run, whoever asks: scope values only fill the
  // row rules' `$scope` slots at bind time, and an unfilled slot is refused
  // (`requireScope`). `maxLimit` guards a query nobody reviewed, so a seeded
  // entry keeps the limit its author chose unless `capAuthored`.
  const runPipeline = (dsl: Query, policyOverride?: ScopePolicy, seeded = false): PipelineResult => {
    const schema = ensureSchema();

    let processedDsl = dsl;
    let engineLimit: number | undefined;
    if (processedDsl.limit === undefined) {
      processedDsl = { ...processedDsl, limit: defaultLimit };
      engineLimit = defaultLimit;
    } else if (processedDsl.limit > maxLimit && (capAuthored || !seeded)) {
      processedDsl = { ...processedDsl, limit: maxLimit };
      engineLimit = maxLimit;
    }

    const entities = discoverEntities(processedDsl);

    // Access is checked on entity names, before any work. Row rules are placed
    // after resolution: only the resolver knows which tables are left-joined.
    const activePolicy = policyOverride ?? scopePolicy;
    if (activePolicy !== undefined) checkScope(entities, activePolicy);

    const resolved = resolve(processedDsl, schema);
    if (activePolicy !== undefined) scopeResolved(resolved, activePolicy);

    const analysis = analyze(resolved, analysisConfig);
    if (analysis.errors.length > 0) {
      throw new VexError(
        'invalid_dsl',
        `Analysis failed: ${analysis.errors.join('; ')}`,
        { errors: analysis.errors, warnings: analysis.warnings },
      );
    }

    const compiled = adapter.compile(resolved);

    return { compiled, places: placesOf(resolved, schema), warnings: analysis.warnings, upgrades: columnUpgrades(processedDsl, upgradedColumns), ...(engineLimit !== undefined ? { engineLimit } : {}) };
  };

  const cutSaid = new Set<string>();

  // A caller that cannot compile a reach keeps the policy it handed over, and
  // is told once per entry.
  const reachUnasked = new Set<string>();
  const policyAtReach = async (fingerprint: string, reach: string, current: ScopePolicy | undefined, options: ExecuteOptions | undefined): Promise<ScopePolicy | undefined> => {
    if (options?.policyForReach === undefined) {
      if (!reachUnasked.has(fingerprint)) {
        reachUnasked.add(fingerprint);
        forgetOldest(reachUnasked);
        console.warn(`[vex] "${fingerprint}" declares reach "${reach}" and was replayed without policyForReach, so it ran under the caller's own policy. Pass policyForReach to serve it at its reach.`);
      }
      return current;
    }
    const narrowed = await options.policyForReach(reach);
    if (narrowed === undefined) throw new VexError('scope_denied', `Reach "${reach}" is not available to this principal.`);
    return narrowed;
  };

  const cutNote = (engineLimit: number | undefined, stated: number | undefined, rowCount: number, shape: unknown, fingerprint: string | undefined): string | undefined => {
    if (engineLimit === undefined || rowCount !== engineLimit) return undefined;
    if (shape !== undefined && !Array.isArray(shape)) return undefined;
    const note =
      stated === undefined
        ? `This list states no limit, so it ran with the engine's defaultLimit of ${engineLimit}, and exactly ${engineLimit} rows came back — it may have been cut. State a \`limit\`.`
        : `This query asks for ${stated} rows, the engine's maxLimit is ${engineLimit}, and exactly ${engineLimit} came back — the list may have been cut. Raise \`maxLimit\` to read more.`;
    if (fingerprint !== undefined && !cutSaid.has(fingerprint)) {
      cutSaid.add(fingerprint);
      forgetOldest(cutSaid);
      console.warn(`[vex] "${fingerprint}": ${note}`);
    }
    return note;
  };

  const compile = (dsl: Query): CompiledQuery =>
    runPipeline(pruneOptional(dsl, 'all')).compiled;

  const test = async (dsl: Query, scopeValues?: ScopeValues): Promise<TestResult> => {
    try {
      const testDsl: Query = { ...pruneOptional(dsl, 'all'), limit: 5 };
      const { compiled, warnings, upgrades } = runPipeline(testDsl);

      const syntheticContext = buildValidationContext(compiled.contextContract);

      // Scope is never synthetic: a test runs as somebody or it is refused.
      const scope: ScopeValues = scopeValues ?? {};
      requireScope(compiled, scope);

      const { rows, warnings: upgradeWarnings } = upgradeOf(await executeQuery(compiled, syntheticContext, scope, adapter, embed), upgrades);

      return { rows, warnings: [...warnings, ...upgradeWarnings], errors: [] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { rows: [], warnings: [], errors: [message] };
    }
  };

  type Resolution = {
    fingerprint: string;
    dsl?: Query;
    cachedIr?: CompiledIr;
    intent?: string;
    shape?: unknown;
    refresh?: Refresh;
    reach?: string;
    // Put there by the host: protected, and with no request hash. No request
    // can produce that: a generated entry always carries its request's hash,
    // and the one field a wire call can change on a stored entry is `protected`.
    seeded?: boolean;
    hit: boolean;
    replaced: boolean;
  };

  const freshOrEvict = (entry: CacheEntry, key: string): boolean => {
    if (isEntryFresh(entry, cachedFingerprint)) return true;
    void cache.delete(key);
    return false;
  };

  const touch = (key: string, entry: CacheEntry): void => {
    const now = Date.now();
    if (isTouchDue(entry, now)) fireAndForget(touchEntry(cache, key, entry, now));
  };

  const resolveFingerprint = async (
    validRequest: QueryRequest,
    hasRequest: boolean,
    requestHash: string | undefined,
    scope: ScopeValues,
  ): Promise<Resolution> => {
    const fp = validRequest.fingerprint;
    if (fp === undefined) {
      return { fingerprint: mintFingerprint(), hit: false, replaced: false };
    }

    const entry = await cache.get(fp, scope);
    if (entry?.kind === 'mutation') {
      throw new VexError(
        'invalid_request',
        `Fingerprint "${fp}" names a mutation — the query engine cannot execute writes. Replay it through the vex endpoint.`,
      );
    }
    if (entry?.kind === 'ok' && freshOrEvict(entry, fp)) {
      if (!hasRequest || entry.requestHash === requestHash) {
        touch(fp, entry);
        return {
          fingerprint: fp,
          dsl: entry.dsl,
          ...(entry.prismIr !== undefined ? { cachedIr: entry.prismIr } : {}),
          ...(entry.intent !== undefined ? { intent: entry.intent } : {}),
          ...(entry.shape !== undefined ? { shape: entry.shape } : {}),
          ...(entry.refresh !== undefined ? { refresh: entry.refresh } : {}),
          ...(entry.reach !== undefined ? { reach: entry.reach } : {}),
          seeded: entry.protected === true && entry.requestHash === undefined,
          hit: true,
          replaced: false,
        };
      }
      if (entry.protected === true) {
        throw new VexError(
          'fingerprint_protected',
          `Fingerprint "${fp}" is protected and this request no longer matches its stored one. Replay it with the fingerprint alone, or use a new name.`,
        );
      }
      return { fingerprint: fp, hit: false, replaced: true };
    }

    if (!hasRequest) {
      throw new VexError('cache_miss', `Unknown fingerprint "${fp}" — pass intent + shape to (re)generate it.`);
    }
    return { fingerprint: fp, hit: false, replaced: false };
  };

  const callerOf = (policy: ScopePolicy | undefined, scope: ScopeValues, tables: readonly string[]): GenerationCaller => ({
    bindings: scopeBindings(behaviors ?? {}, tables, scope),
    read: async (dsl) => {
      const pruned = pruneOptional(dsl, 'all');
      const { compiled, warnings, upgrades } = runPipeline(pruned, policy);
      requireScope(compiled, scope);
      if (compiled.paramSlots.some((slot) => slot.kind === 'semantic' || slot.embed === true)) {
        return { rows: [], sql: compiled.sql, warnings: [...warnings, 'Semantic params present — execution skipped, SQL structure validated only'] };
      }
      // `$context` binds NULL: a probe asks whether the query runs, and NULL
      // compares against a column of any type, where a typed guess ('' against
      // a date column) is a cast error.
      const params = compiled.paramSlots.map((slot) => (slot.kind === 'scope' ? bindAgo(scope[slot.key]) : null));
      const { rows, warnings: upgradeWarnings } = upgradeOf(await adapter.execute(compiled, params), upgrades);
      return { rows, sql: compiled.sql, warnings: [...warnings, ...upgradeWarnings] };
    },
  });

  const generateMissingDsl = async (
    validRequest: QueryRequest,
    flightKey: string,
    negKey: string,
    entities: string[] | undefined,
    policy: ScopePolicy | undefined,
    scope: ScopeValues,
  ): Promise<Query> => {
    if (generateDsl === undefined) {
      throw new VexError('agent_failed', 'No query generation function available and no cached query found');
    }

    const { effects: _, ...fullSchema } = ensureSchema();
    const agentSchema = {
      ...fullSchema,
      entities: fullSchema.entities.filter(
        (e) => (entities === undefined || entities.includes(e.name)) && (policy === undefined || canReadTable(policy, e.name)),
      ),
    };

    const generate = async (): Promise<Query> => {
      try {
        return await generateDsl(validRequest, agentSchema, callerOf(policy, scope, agentSchema.entities.map((e) => e.name)));
      } catch (err) {
        if (isVexError(err) && err.code === 'unsatisfiable') {
          const now = Date.now();
          await cache.set(negKey, {
            kind: 'unsatisfiable',
            reason: err.message,
            createdAt: now,
            expiresAt: now + unsatisfiableTtlMs,
            ...(validRequest.intent !== undefined ? { intent: validRequest.intent } : {}),
            shape: validRequest.shape,
            ...(cachedFingerprint !== undefined ? { schemaFingerprint: cachedFingerprint } : {}),
          });
        }
        throw err;
      }
    };

    // Keyed by request and policy: callers who can see different tables get
    // different generations, and one's "unsatisfiable" is not the other's.
    const existing = inFlight.get(flightKey);
    if (existing !== undefined) return existing;

    const generation = generate();
    inFlight.set(flightKey, generation);
    try {
      return await generation;
    } finally {
      inFlight.delete(flightKey);
    }
  };

  type MapResult = { result: JsonValue; storedRowCount: number; upgradeWarnings: string[]; executionMs: number; mappingMs?: number; mappedIr?: CompiledIr; mappedConfig?: unknown };

  // A mapping reads `$.context` and `$.scope` beside `$.result`, so a reactive
  // read shares rows between callers and maps them per caller.
  const mapRows = (
    rows: Row[],
    shape: unknown,
    ir: CompiledIr,
    context: Record<string, unknown>,
    scope: Record<string, unknown>,
  ): JsonValue => {
    const single = !Array.isArray(shape);
    const source = {
      result: single ? (rows[0] ?? null) : rows,
      context,
      scope,
    } as unknown as JsonObject;
    return executePrism(ir, source);
  };

  const executeAndMap = async (
    compiled: CompiledQuery,
    validRequest: QueryRequest,
    cachedIr: CompiledIr | undefined,
    context: Record<string, unknown>,
    scope: Record<string, unknown>,
    upgrades: readonly ColumnUpgrade[],
  ): Promise<MapResult> => {
    const execStart = Date.now();
    const stored = await executeQuery(compiled, context, scope, adapter, embed);
    const { rows, warnings: upgradeWarnings } = upgradeOf(stored, upgrades);
    const executionMs = Date.now() - execStart;
    emit({ type: 'query.rows', count: rows.length, executionMs });

    let result: JsonValue = rows as unknown as JsonValue;
    let mappingMs: number | undefined;
    let mappedIr: CompiledIr | undefined = cachedIr;
    let mappedConfig: unknown;

    if (validRequest.shape !== undefined) {
      if (cachedIr !== undefined) {
        const mapStart = Date.now();
        result = mapRows(rows, validRequest.shape, cachedIr, context, scope);
        mappingMs = Date.now() - mapStart;
      } else if (mapToShape !== undefined) {
        const mapStart = Date.now();
        const mapped = await mapToShape(rows, validRequest.shape, validRequest.intent);
        mappingMs = Date.now() - mapStart;
        result = mapped.transformed;
        mappedIr = mapped.ir;
        mappedConfig = mapped.config;
      }
      if (mappingMs !== undefined) emit({ type: 'query.mapped', mappingMs });
    }

    return { result, storedRowCount: stored.length, upgradeWarnings, executionMs, mappingMs, mappedIr, ...(mappedConfig !== undefined ? { mappedConfig } : {}) };
  };

  const execute = async (
    request: QueryRequest,
    options?: ExecuteOptions,
  ): Promise<QueryResponse> => {
    if (exceedsDepth(request)) throw new VexError('invalid_request', `Invalid request: ${depthRefusal()}`);
    const parsed = QueryRequestSchema.safeParse(dropNullIntentAndFingerprint(request));
    if (!parsed.success) {
      throw new VexError('invalid_request', `Invalid request: ${parsed.error.message}`);
    }

    const validRequest = parsed.data;
    const scope: ScopeValues = options?.scope ?? {};
    checkAgo(scope);
    let activePolicy = options?.scopePolicy ?? scopePolicy;
    const t0 = Date.now();

    const hasRequest = validRequest.shape !== undefined && validRequest.shape !== null;
    if (validRequest.fingerprint === undefined && !hasRequest) {
      throw new VexError('invalid_request', 'Pass a fingerprint (replay) or intent + shape (generate) — or both (named slot).');
    }
    const requestHash = hasRequest ? computeRequestHash(validRequest) : undefined;
    const flightKey = requestHash !== undefined ? `${requestHash}:${computePolicyKey(activePolicy)}` : undefined;
    const negKey = flightKey !== undefined ? `neg:${flightKey}` : undefined;
    emit({
      type: 'query.start',
      intent: validRequest.intent,
      shape: validRequest.shape,
      fingerprint: validRequest.fingerprint,
      entities: options?.entities,
    });

    const cached = await resolveFingerprint(validRequest, hasRequest, requestHash, scope);
    emit({ type: 'query.cache', hit: cached.hit, fingerprint: cached.fingerprint, replaced: cached.replaced });
    if (cached.reach !== undefined) activePolicy = await policyAtReach(cached.fingerprint, cached.reach, activePolicy, options);

    let dsl = cached.dsl;
    let agentMs: number | undefined;
    if (dsl === undefined) {
      if (options?.locked === true) {
        throw new VexError('locked', 'This endpoint is replay-only — unknown or changed fingerprints cannot generate here.');
      }
      if (flightKey === undefined || negKey === undefined) {
        throw new VexError('invalid_request', 'Generation needs intent + shape.');
      }
      const negative = await cache.get(negKey);
      if (negative?.kind === 'unsatisfiable' && freshOrEvict(negative, negKey)) {
        emit({ type: 'query.error', code: 'unsatisfiable', message: negative.reason });
        throw new VexError('unsatisfiable', negative.reason);
      }
      const agentStart = Date.now();
      dsl = await generateMissingDsl(validRequest, flightKey, negKey, options?.entities, activePolicy, scope);
      agentMs = Date.now() - agentStart;
      emit({ type: 'query.dsl', dsl, agentMs });
    }

    const presence = presenceOf(validRequest.context);
    const shaped = pruneOptional(applySortContext(dsl, validRequest.context), presence);
    const { compiled, places, warnings, upgrades, engineLimit } = runPipeline(shaped, activePolicy, cached.seeded === true);
    noteVariant(cached.fingerprint, presenceSignature(dsl, presence), warnings);
    emit({ type: 'query.sql', sql: compiled.sql, warnings });

    requireScope(compiled, scope);
    const context = validRequest.context;
    const missingKeys = findMissingContext(compiled, context);

    if (missingKeys.length > 0) {
      return {
        result: [],
        meta: {
          cache: {
            hit: cached.hit,
            fingerprint: cached.fingerprint,
            intent: cached.intent ?? validRequest.intent,
            ...(cached.replaced ? { replaced: true } : {}),
          },
          context: buildContextContract(compiled, optionalKeysOf(dsl)),
          warnings: warnings.length > 0 ? warnings : undefined,
          missingContext: missingKeys,
        },
      };
    }

    const effectiveRequest = hasRequest ? validRequest : { ...validRequest, shape: cached.shape };

    // Reactive only when the mapping is already compiled: a later answer must
    // never wait on a model.
    const reactiveIr = cached.cachedIr;
    if (cached.hit && cached.refresh === 'reactive' && (effectiveRequest.shape === undefined || reactiveIr !== undefined)) {
      const shape = effectiveRequest.shape;
      const { signal, onChange, onFollow, callerNow } = options ?? {};
      const hashOf = ({ result, upgraded }: ReactiveAnswer): string => canonicalHash([result, upgraded]);
      let told: string | undefined;

      const vectors = new Map<string, number[]>();
      const embedOnce: typeof embed =
        embed &&
        (async (text, dimensions) => {
          const key = canonicalHash([text, dimensions]);
          const vector = vectors.get(key) ?? (await embed(text, dimensions));
          vectors.set(key, vector);
          return vector;
        });

      // An `ago` value of a window is bound when the rows are fetched, and the key names its span: who share the rest
      // share the rows. Any other is bound now, and the key moves with it.
      const readAs = async (caller: ScopeValues, first: PipelineResult, policy: ScopePolicy | undefined): Promise<RowsReading & { answer: (stored: Row[]) => ReactiveAnswer }> => {
        checkAgo(caller);
        const asked = windowsOf(shaped, caller, ensureSchema());
        const ran = asked.length === 0 ? first : runPipeline(withWindowColumns(shaped, asked), policy, cached.seeded === true);
        const windows = keptWindows(asked, ran.compiled.paramSlots);
        requireScope(ran.compiled, caller);
        const bound = { ...atMoment(caller, Date.now()), ...Object.fromEntries(windows.map(({ key }) => [key, caller[key]])) };
        const spans = Object.fromEntries(windows.map(({ key, span }) => [key, `ago ${String(span)}`]));
        const params = await resolveParams(ran.compiled.paramSlots, context, { ...bound, ...spans }, embedOnce);
        const answer = (fetched: Row[]): ReactiveAnswer => {
          const stored = withoutWindowColumns(fetched, asked);
          const { rows, warnings: upgraded } = upgradeOf(stored, ran.upgrades);
          const result = shape === undefined || reactiveIr === undefined ? (rows as unknown as JsonValue) : mapRows(rows, shape, reactiveIr, context, atMoment(caller, Date.now()));
          const cut = cutNote(ran.engineLimit, shaped.limit, stored.length, shape, validRequest.fingerprint);
          const said = [...ran.warnings, ...upgraded, ...(cut === undefined ? [] : [cut])];
          return {
            result,
            upgraded,
            meta: {
              cache: { hit: cached.hit, fingerprint: cached.fingerprint, intent: cached.intent ?? validRequest.intent },
              context: buildContextContract(ran.compiled, optionalKeysOf(dsl)),
              warnings: said.length > 0 ? said : undefined,
            },
          };
        };
        return {
          // The compiled SQL and its bound values: scope is inside both, so two
          // callers share rows exactly when they would get the same rows.
          key: canonicalHash([ran.compiled.sql, params]),
          source: {
            tables: followedTables(discoverEntities(shaped), ensureSchema()),
            places: bindPlaces(ran.places, context, caller),
            fetch: async () => adapter.execute(ran.compiled, windows.length === 0 ? params : await resolveParams(ran.compiled.paramSlots, context, bound, embedOnce)),
            ...(windows.length === 0 ? {} : { until: (rows: Row[]) => windowEnd(windows, rows) }),
          },
          answer,
          deliver: (stored) => {
            const next = answer(stored);
            const hash = hashOf(next);
            if (hash === told) return;
            told = undefined;
            onChange?.({ result: next.result, meta: next.meta });
            told = hash;
          },
        };
      };

      const reading = await readAs(scope, { compiled, places, warnings, upgrades, engineLimit }, activePolicy);
      const execStart = Date.now();
      if (signal !== undefined && onChange !== undefined) await hearChanges();
      const rows = await live.read(reading.key, reading.source);
      const executionMs = Date.now() - execStart;
      emit({ type: 'query.rows', count: rows.length, executionMs });
      const first = reading.answer(rows);
      if (signal !== undefined && onChange !== undefined) {
        told = hashOf(first);
        const again = async (): Promise<RowsReading> => {
          const caller = { ...options, ...(await callerNow?.()) };
          const own = caller.scopePolicy ?? scopePolicy;
          const policy = cached.reach === undefined ? own : await policyAtReach(cached.fingerprint, cached.reach, own, caller);
          return readAs(caller.scope ?? {}, runPipeline(shaped, policy, cached.seeded === true), policy);
        };
        // An `ago` value outside a window moves the read's key at each re-check, whoever calls.
        const moves = callerNow !== undefined || Object.values(scope).some((value) => spanOf(value) !== undefined);
        live.follow(reading.key, reading.source, rows, { fingerprint: cached.fingerprint, deliver: reading.deliver, ...(moves ? { again } : {}) }, signal);
        if (!signal.aborted) onFollow?.();
      }
      emit({ type: 'query.done', totalMs: Date.now() - t0 });
      return { result: first.result, meta: { ...first.meta, timing: { executionMs } } };
    }
    const { result, storedRowCount, upgradeWarnings, executionMs, mappingMs, mappedIr, mappedConfig } = await executeAndMap(
      compiled, effectiveRequest, cached.cachedIr, context, atMoment(scope, Date.now()), upgrades,
    );
    const cut = cutNote(engineLimit, shaped.limit, storedRowCount, effectiveRequest.shape, validRequest.fingerprint);
    const said = [...warnings, ...upgradeWarnings, ...(cut === undefined ? [] : [cut])];

    if (!cached.hit) {
      const now = Date.now();
      const entry: OkCacheEntry = {
        kind: 'ok',
        dsl,
        ...(mappedIr !== undefined ? { prismIr: mappedIr } : {}),
        ...(mappedConfig !== undefined ? { mapping: mappedConfig } : {}),
        createdAt: now,
        lastUsedAt: now,
        ...(requestHash !== undefined ? { requestHash } : {}),
        ...(validRequest.intent !== undefined ? { intent: validRequest.intent } : {}),
        shape: validRequest.shape,
        ...(cachedFingerprint !== undefined ? { schemaFingerprint: cachedFingerprint } : {}),
      };
      await cache.set(cached.fingerprint, entry);
    }

    emit({ type: 'query.done', totalMs: Date.now() - t0 });

    return {
      result,
      meta: {
        cache: {
          hit: cached.hit,
          fingerprint: cached.fingerprint,
          intent: cached.intent ?? validRequest.intent,
          ...(cached.replaced ? { replaced: true } : {}),
        },
        context: buildContextContract(compiled, optionalKeysOf(dsl)),
        timing: {
          ...(agentMs !== undefined ? { agentMs } : {}),
          executionMs,
          ...(mappingMs !== undefined ? { mappingMs } : {}),
        },
        warnings: said.length > 0 ? said : undefined,
      },
    };
  };

  const getDslSchema = (): object =>
    z.toJSONSchema(QuerySchema, { target: 'draft-7', reused: 'ref' });

  const getSchema = (): DatabaseSchema | undefined => cachedSchema;

  return {
    introspect,
    execute,
    compile,
    test,
    getDslSchema,
    getSchema,
    tablesRead: (dsl) => followedTables(discoverEntities(dsl), ensureSchema()),
    cache,
    ...(scopePolicy !== undefined ? { scopePolicy } : {}),
    invalidate: (tables, writes) => {
      if (writes === undefined) return live.invalidate(tables);
      const triggered = [...new Set(tablesTriggeredBy(writes, cachedSchema).flatMap((table) => [table, ...sharing(table)]))].filter((table) => !tables.includes(table));
      noteOwn(writes, triggered);
      live.invalidate(tables, (places) => mayChange(writes, places));
      if (triggered.length > 0) live.invalidate(triggered);
    },
    rows: {
      stats: live.stats,
      stop: async () => {
        rowsStopped = true;
        watchers.clear();
        await Promise.all([live.stop(), feed?.stop()]);
      },
    },
    changes: {
      heard: () => feedHeard,
      watch: (tables, listener) => {
        if (rowsStopped) return () => {};
        const watcher: Watcher = { tables: [...tables], listener, heard: undefined };
        watchers.add(watcher);
        // Told once the link is proven or not, and at once where that is known already.
        if (adapter.changes === undefined || feedHeard !== undefined) tellHeard(watcher);
        else void hearChanges();
        return () => {
          watchers.delete(watcher);
        };
      },
    },
  };
};
