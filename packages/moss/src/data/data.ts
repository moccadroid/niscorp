import type { Context, Env, Hono } from 'hono';
import { migrate, upgradeStore } from '@niscorp/strata/postgres';
import { handleDiscovery, installChangeTriggers } from '@niscorp/vex';
import { StrataError } from '@niscorp/strata';
import type { Sequence, Upgrader } from '@niscorp/strata';
import type { DocumentStore } from '@niscorp/strata/postgres';
import type { CacheBackend, CacheEntry, DatabaseAdapter, ExecuteRecord, MutationClient, PgPool, Query, QueryEngine, QueryEngineConfig, QueryResponse, ScopePolicy } from '@niscorp/vex';
import { memoKey } from '../identity';
import type { ResolvedIdentity } from '../identity';
import type { NiscApp, ViewReads } from '../manifest';
import { emitterOf } from '../runtime';
import type { Telemetry } from '../runtime';
import { createDataLayer, createGrammarUpgrader, vexRecordToSpan } from './engine';
import type { EntryCache } from './engine';
import { tableSequencesOf } from './migrate';
import type { FeatureTables } from './migrate';
import { POINTER, createOwnEntries, createPointer } from './own-entries';
import type { OwnEntries, Pointer, Replay } from './own-entries';
import { createExecuteAs, createExecuteAsOrThrow, createPolicies, resolvePolicyForRoles } from './policy';
import { ARTIFACT_TABLES } from './tables';
import type { ExecuteAs, ExecuteAsDeps } from './policy';
import { createIntentAnswers, createVexRoutes } from './routes';
import type { AnswerIntent, ExistingQuery, Intent, QueryWriters, RequestLimit } from './routes';
import { createWriteNotifier } from './writes';
import type { WriteListener } from './writes';

export type DataConfig = {
  pool: PgPool;
  db: MutationClient;
  cache?: CacheBackend;
  vexConfig?: QueryEngineConfig['config'];
  vexRows?: QueryEngineConfig['rows'];
  embed?: QueryEngineConfig['embed'];
  views?: NiscApp['views'];
  viewExtensions?: NiscApp['viewExtensions'];
  migrations?: 'apply' | 'verify';
  migrationsAhead?: readonly string[] | undefined;
  storesSessions: boolean;
  featureTables?: readonly FeatureTables[];
  tables?: readonly Sequence[];
  grammars?: readonly Sequence[];
  upgradedColumns?: NiscApp['upgradedColumns'];
  charter: NiscApp['charter'];
  behaviors?: NiscApp['behaviors'];
  // Row rules of moss's own, for tables whose rows are somebody's. They are part
  // of every policy, and are not shown to the engine that writes a query for an
  // intent: its tables may be a list these are not in.
  rowRules?: NiscApp['behaviors'];
  telemetry?: Telemetry;
  answerReadableRows?: boolean;
  checkMovedRows?: boolean;
};

type Caller = Pick<ResolvedIdentity, 'memoKey' | 'roles'>;

export type DataRoutesConfig<E extends Env> = {
  resources?: Readonly<Record<string, readonly string[] | { entities: readonly string[] }>>;
  scope: (c: Context<E>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  caller: (c: Context<E>) => Caller;
  requestLimit?: RequestLimit<E>;
  answers?: (c: Context<E>) => boolean;
};

export type Data = {
  grants: readonly string[];
  views?: readonly ViewReads[];
  grammars: Upgrader;
  askEntriesFirst: EntryCache['askFirst'];
  policyOf: (who: Caller) => ScopePolicy;
  policyForRoles: (roles: readonly string[]) => ScopePolicy;
  fingerprints: () => Promise<readonly string[]>;
  fingerprintsFor: (who: Caller) => Promise<string[]>;
  // What vex's cache answers under a fingerprint for nobody in particular: an entry the artifactory keeps, or one vex wrote.
  vexEntry: (fingerprint: string) => Promise<CacheEntry | undefined>;
  // Throws, with vex's sentence, where the query does not run against the schema.
  compileQuery: (dsl: Query) => void;
  executeAs: ExecuteAs;
  executeAsOrThrow: ExecuteAs;
  answerIntent: (writers: QueryWriters, asked: Intent | ExistingQuery, who: Caller, scope: Record<string, unknown>) => Promise<QueryResponse>;
  ownEntries: (feature: string, entries: OwnEntries['entries']) => Promise<Replay>;
  artifactEntries: (entries: OwnEntries['entries'], rules: NonNullable<OwnEntries['rules']>) => Promise<Replay>;
  routes: <E extends Env>(config: DataRoutesConfig<E>) => Hono<E>;
  upgradeStore: (feature: string, store: DocumentStore) => Promise<void>;
  onWrite: (listener: WriteListener) => () => void;
  pointer: Pointer;
  dropOnChange: (changed: (listener: () => void) => () => void) => void;
  // What the database tells this process each commit wrote: vex's `changes.watch`.
  changes: QueryEngine['changes'];
  rowsStats: QueryEngine['rows']['stats'];
  // The tables a read's answer comes from; none for a fingerprint that is not a read.
  tablesRead: (fingerprint: string) => Promise<readonly string[]>;
  // Ends every followed read and watch, and the connection the engine listens to the database on.
  stop: () => Promise<void>;
};

const callerOfRoles = (roles: readonly string[]): Caller => ({ memoKey: memoKey(roles, undefined), roles });

export type PreparedEngine = Pick<Data, 'grants' | 'views' | 'grammars'> & {
  engine: QueryEngine;
  adapter: DatabaseAdapter;
  askFirst: EntryCache['askFirst'];
  upgradeStore: (store: DocumentStore) => Promise<void>;
};

const prepareEngine = async (config: DataConfig): Promise<PreparedEngine> => {
  // The tables exist before the engine introspects: a table created after
  // that is one no grant can reach, and nothing says so.
  const mode = config.migrations ?? 'verify';
  await migrate(config.pool, tableSequencesOf(config), { mode, complete: true, ahead: config.migrationsAhead ?? [] }).catch((error: unknown) => {
    if (!(error instanceof StrataError) || error.code !== 'PENDING') throw error;
    throw new StrataError(
      'PENDING',
      `The database is ${error.details.length} migration${error.details.length === 1 ? '' : 's'} behind this code, and the server only checks its tables at boot. ` +
        'Rehearse them with `npx nisc migrate --check`, then apply them with `npx nisc migrate`. ' +
        "A database that starts empty every time (PGlite in memory) is migrated at boot instead: its runtime sets `migrations: 'apply'`.",
      error.details,
      { cause: error },
    );
  });
  // As `nisc migrate` does; under 'verify' a table that does not tell yet is counted once a minute while it is followed.
  if (mode === 'apply') await installChangeTriggers(config.pool);
  const grammars = await createGrammarUpgrader({ grammars: config.grammars });
  const layer = await createDataLayer({ ...config, upgrader: grammars });
  return {
    grammars,
    engine: layer.engine,
    grants: layer.grants,
    views: layer.views,
    adapter: layer.adapter,
    askFirst: layer.askFirst,
    upgradeStore: async (store) => {
      await upgradeStore(config.pool, store, grammars);
    },
  };
};

const lazyIntentAnswers = (prepared: PreparedEngine, config: Pick<DataConfig, 'behaviors' | 'vexConfig' | 'embed' | 'upgradedColumns'>): (() => AnswerIntent) => {
  const { engine } = prepared;
  let answers: AnswerIntent | undefined;
  const answering = (): AnswerIntent => {
    if (answers !== undefined) return answers;
    const schema = engine.getSchema();
    if (schema === undefined) throw new Error('moss: an intent was asked before the engine had read the database.');
    answers = createIntentAnswers({
      adapter: prepared.adapter,
      schema,
      cache: engine.cache,
      ...(config.behaviors !== undefined ? { behaviors: config.behaviors } : {}),
      ...(config.vexConfig !== undefined ? { vexConfig: config.vexConfig } : {}),
      ...(config.embed !== undefined ? { embed: config.embed } : {}),
      ...(config.upgradedColumns !== undefined ? { upgradedColumns: config.upgradedColumns, upgrader: prepared.grammars } : {}),
    });
    return answers;
  };
  return answering;
};

const tablesByFeature =
  (config: Pick<DataConfig, 'featureTables'>) =>
  (feature: string): readonly string[] => {
    const kept = (config.featureTables ?? []).find((tables) => tables.feature === feature);
    if (kept === undefined) throw new Error(`moss: the data module was asked for the tables of a feature it was never told of ("${feature}").`);
    return kept.names;
  };

// A feature's tables, the artifactory's and the pointer's are read by their owner's own entries, on an engine of their own that upgrades nothing.
const refuseUpgradedOwnedTables = (config: Pick<DataConfig, 'featureTables' | 'upgradedColumns'>): void => {
  const owners = new Map<string, string>([
    ...(config.featureTables ?? []).flatMap((tables) => tables.names.map((name): [string, string] => [name, `the feature "${tables.feature}"`])),
    ...ARTIFACT_TABLES.map((name): [string, string] => [name, 'the artifactory']),
    ...POINTER.tables.map((name): [string, string] => [name, POINTER.owner]),
  ]);
  const owned = Object.keys(config.upgradedColumns ?? {}).flatMap((table) => {
    const owner = owners.get(table);
    return owner === undefined ? [] : [`"${table}" is ${owner}'s`];
  });
  if (owned.length > 0) {
    throw new Error(`moss: the app's \`upgradedColumns\` name tables it does not own (${owned.join('; ')}). Their owner reads them as stored: name only the app's own tables.`);
  }
};

const createUpgradeStore =
  (prepared: PreparedEngine, tablesOf: (feature: string) => readonly string[]): Data['upgradeStore'] =>
  async (feature, store) => {
    const own = tablesOf(feature);
    if (store.schema !== undefined) {
      throw new Error(
        `moss: the feature "${feature}" asked for the documents of a store in the schema "${store.schema}" to be upgraded. ` + 'To a feature a store is named by its table alone: one of its own.',
      );
    }
    if (!own.includes(store.table)) {
      throw new Error(`moss: the feature "${feature}" asked for the documents stored in "${store.table}" to be upgraded, and that table is not its own (its own: ${own.join(', ') || 'none'}).`);
    }
    await prepared.upgradeStore(store);
  };

export const createDataWith = (
  prepared: PreparedEngine,
  config: Pick<DataConfig, 'db' | 'charter' | 'behaviors' | 'rowRules' | 'telemetry' | 'vexConfig' | 'embed' | 'featureTables' | 'upgradedColumns' | 'answerReadableRows' | 'checkMovedRows'>,
): Data => {
  refuseUpgradedOwnedTables(config);
  const { grammars, engine, grants, views } = prepared;
  const governed = { charter: config.charter, behaviors: { ...config.behaviors, ...config.rowRules } };
  const policies = createPolicies({ ...governed, grants });

  const emit = emitterOf(config.telemetry);
  const onExecute = emit === undefined ? undefined : (record: ExecuteRecord) => emit(vexRecordToSpan(record));

  const executeAsDeps: ExecuteAsDeps = {
    engine,
    db: config.db,
    policyFor: (roles) => policies.of(callerOfRoles(roles)),
    policyAtReach: (roles, reach) => policies.atReach(callerOfRoles(roles), reach),
    ...(onExecute !== undefined ? { onExecute } : {}),
    ...(config.checkMovedRows === false ? { checkMovedRows: false } : {}),
  };

  const writes = createWriteNotifier();

  const answering = lazyIntentAnswers(prepared, config);

  const ownEntries = (own: OwnEntries, told: ((record: ExecuteRecord) => void) | undefined): Promise<Replay> =>
    createOwnEntries({ adapter: prepared.adapter, db: config.db, engine, ...(told !== undefined ? { onExecute: told } : {}) })(own);

  const tablesOf = tablesByFeature(config);

  // No span for the pointer's entries: a poll is not something a request did.
  let pointerEntries: Promise<Replay> | undefined;
  const pointerReplay = (): Promise<Replay> => {
    pointerEntries ??= ownEntries(POINTER, undefined).catch((error: unknown) => {
      pointerEntries = undefined;
      throw error;
    });
    return pointerEntries;
  };

  return {
    grants,
    views,
    grammars,
    askEntriesFirst: prepared.askFirst,
    stop: () => engine.rows.stop(),
    changes: engine.changes,
    rowsStats: engine.rows.stats,
    tablesRead: async (fingerprint) => {
      const entry = await engine.cache.get(fingerprint);
      return entry?.kind === 'ok' ? engine.tablesRead(entry.dsl) : [];
    },
    fingerprints: async () => (await engine.cache.keys?.()) ?? [],
    policyOf: policies.of,
    // Compiled afresh and not taken from the kept ones: the caller owns its
    // copy, and nothing it does to it reaches a policy a request is served under.
    policyForRoles: (roles) => resolvePolicyForRoles(governed, grants, roles),
    fingerprintsFor: async (who) => (await handleDiscovery({ engine, locked: true, scopePolicy: policies.of(who) })).fingerprints.map((entry) => entry.fingerprint).sort(),
    vexEntry: (fingerprint) => engine.cache.get(fingerprint),
    compileQuery: (dsl) => {
      engine.compile(dsl);
    },
    executeAs: createExecuteAs(executeAsDeps),
    executeAsOrThrow: createExecuteAsOrThrow(executeAsDeps),
    answerIntent: async (writers, asked, who, scope) =>
      answering()(writers, asked, { policy: policies.of(who), policyAtReach: (reach) => policies.atReach(who, reach), scope }),
    ownEntries: async (feature, entries) => ownEntries({ owner: `the feature "${feature}"`, entries, tables: tablesOf(feature) }, onExecute),
    artifactEntries: (entries, rules) => ownEntries({ owner: 'the artifactory', entries, tables: ARTIFACT_TABLES, rules }, onExecute),
    routes: <E extends Env>(routing: DataRoutesConfig<E>): Hono<E> =>
      createVexRoutes<E>({
        engine,
        db: config.db,
        resources: routing.resources,
        scope: routing.scope,
        policy: (c) => policies.of(routing.caller(c)),
        policyAtReach: (c, reach) => policies.atReach(routing.caller(c), reach),
        ...(routing.answers !== undefined ? { answers: routing.answers } : {}),
        ...(routing.requestLimit !== undefined ? { requestLimit: routing.requestLimit } : {}),
        ...(onExecute !== undefined ? { onExecute } : {}),
        writes,
        ...(config.answerReadableRows === true ? { answerReadableRows: true } : {}),
        ...(config.checkMovedRows === false ? { checkMovedRows: false } : {}),
      }),
    upgradeStore: createUpgradeStore(prepared, tablesOf),
    onWrite: writes.subscribe,
    pointer: createPointer(pointerReplay),
    dropOnChange: (changed) => {
      changed(policies.drop);
    },
  };
};

export const createData = async (config: DataConfig): Promise<Data> => createDataWith(await prepareEngine(config), config);
