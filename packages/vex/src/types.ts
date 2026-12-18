import type { ScopePolicy, ScopeValues } from './scope/scope.types.js';
import type { CacheBackend } from './cache/cache.types.js';
import type { DatabaseAdapter, CompiledQuery, Row } from './adapters/adapter.types.js';
import type { DatabaseSchema } from './schemas/database.schema.js';
import type { Query } from './schemas/query.schema.js';
import type { QueryRequest, QueryResponse } from './schemas/request.schema.js';
import type { TestResult } from './engine/engine.types.js';
import type { VexEventHandler } from './events.js';
import type { CompiledIr, JsonValue } from '@niscorp/prism';
import type { LiveRowsConfig, LiveRowsStats } from './engine/live.js';
import type { ScopeBehaviors } from './scope/grants.js';
import type { WriteResult } from './mutations/engine.js';
import type { ColumnUpgrader, UpgradedColumns } from './engine/upgraded-columns.js';

export type GenerationCaller = {
  read: (dsl: Query) => Promise<{ rows: Row[]; sql: string; warnings: string[] }>;
  bindings: ScopeBinding[];
};

export type ScopeBinding = { entity: string; field: string; key: string };

export type GenerateDsl = (request: QueryRequest, schema: DatabaseSchema, caller: GenerationCaller) => Promise<Query>;

/**
 * The IR is replayed against an envelope whose `result` is the rows for an array shape, the first row for any other.
 * `config` is the prism config the IR was compiled from: a compiled form cannot be read back, or upgraded when prism changes.
 */
// `intent`: what the request asked for, when it asked in words, so the mapping can give a value the form it asked for.
export type MapToShape = (rows: Row[], shape: unknown, intent?: string) => Promise<{ ir: CompiledIr; config: unknown; transformed: JsonValue }>;

export type QueryEngineConfig = {
  adapter: DatabaseAdapter;
  embed?: (text: string, dimensions?: number) => Promise<number[]>;
  scope?: ScopePolicy;
  cache?: CacheBackend;
  onEvent?: VexEventHandler;
  generateDsl?: GenerateDsl;
  /**
   * Read for one thing: which columns a scope key is bound to, so a generation
   * can be told who its caller is (GenerationCaller.bindings). A compiled
   * policy cannot say it: it keeps only the phases a caller is granted.
   */
  behaviors?: ScopeBehaviors;
  mapToShape?: MapToShape;
  upgradedColumns?: UpgradedColumns;
  upgrader?: ColumnUpgrader;
  rows?: LiveRowsConfig;
  config?: {
    maxNestingDepth?: number;
    defaultLimit?: number;
    maxLimit?: number;
    // A seeded entry's own limit is honoured past `maxLimit`; `true` clamps
    // those entries as well.
    capAuthored?: boolean;
    rejectCartesianProducts?: boolean;
    warnUnindexedFilters?: boolean;
    rejectUnindexedFilters?: boolean;
    entities?: string[];
    views?: readonly string[];
    viewExtensions?: readonly string[];
    unsatisfiableTtlMs?: number;
    // 0: unbounded.
    statementTimeoutMs?: number;
    // A warning threshold, not a limit on what runs.
    maxPresenceVariants?: number;
  };
};

export type QueryEngine = {
  introspect: () => Promise<DatabaseSchema>;
  execute: (request: QueryRequest, options?: ExecuteOptions) => Promise<QueryResponse>;
  compile: (dsl: Query) => CompiledQuery;
  /** The tables a read's answer comes from, a view's own included. */
  tablesRead: (dsl: Query) => readonly string[];
  test: (dsl: Query, scope?: ScopeValues) => Promise<TestResult>;
  getDslSchema: () => object;
  getSchema: () => DatabaseSchema | undefined;
  cache: CacheBackend;
  // The policy given to `createQueryEngine`: a call that passes none runs under it.
  readonly scopePolicy?: ScopePolicy;
  // `writes`, where they are all that changed these tables: a reactive read none of them can have changed is not asked again.
  invalidate: (tables: readonly string[], writes?: readonly WriteResult[]) => void;
  /** `stop` ends every follow, and settles once no read of a followed or stored result, and nothing of the listening, is still out. */
  rows: { stats: () => LiveRowsStats; stop: () => Promise<void> };
  /**
   * `watch` hears each of `tables` a committed transaction wrote, whoever wrote it, this engine included. `hearing` is
   * told whether the database tells this process of every one of them: once that is known, then each time it changes.
   * While it is false, a write to one is heard only where a followed read reads it and its count of writes moved, and not
   * at once; after false, true means what was missed is not known. `rows.stop` ends every watch. Returns what ends this
   * one.
   */
  changes: {
    watch: (tables: readonly string[], listener: ChangeListener) => () => void;
    /** Whether the database is heard: undefined until that is known, and while nothing was watched or followed. */
    heard: () => boolean | undefined;
  };
};

export type ChangeListener = { changed: (tables: readonly string[]) => void; hearing: (heard: boolean) => void };

export type ExecuteOptions = {
  scope?: ScopeValues;
  entities?: string[];
  locked?: boolean;
  scopePolicy?: ScopePolicy;
  policyForReach?: (reach: string) => Promise<ScopePolicy | undefined> | ScopePolicy | undefined;
  /** `signal` and `onChange` go together; both are ignored for a snapshot read. */
  signal?: AbortSignal;
  onChange?: (response: QueryResponse) => void;
  /** Called before the first answer is returned, where later ones can follow it: never for a snapshot read. */
  onFollow?: () => void;
  /** Who is following by now, asked once per `rows.ttlMs`. What it leaves out stays as this call was given it. */
  callerNow?: () => Promise<CallerNow> | CallerNow;
};

export type CallerNow = Pick<ExecuteOptions, 'scope' | 'scopePolicy' | 'policyForReach'>;
