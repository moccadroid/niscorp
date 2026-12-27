import { Hono } from 'hono';
import type { Context, Env, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { vex } from '@niscorp/vex/hono';
import { createQueryEngine } from '@niscorp/vex';
import type {
  CacheBackend,
  DatabaseAdapter,
  DatabaseSchema,
  ExecuteRecord,
  GenerateDsl,
  MapToShape,
  MutationClient,
  QueryEngine,
  QueryEngineConfig,
  QueryResponse,
  ScopeBehaviors,
  ScopePolicy,
} from '@niscorp/vex';
import { writeRequestOf } from './writes';
import type { WriteNotifier } from './writes';

export type VexRoutesDeps<E extends Env> = {
  engine: QueryEngine;
  db: MutationClient;
  resources?: Readonly<Record<string, readonly string[] | { entities: readonly string[] }>>;
  scope: (c: Context<E>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  policy: (c: Context<E>) => ScopePolicy;
  policyAtReach: (c: Context<E>, reach: string) => ScopePolicy;
  onExecute?: (record: ExecuteRecord) => void;
  writes: Pick<WriteNotifier, 'within' | 'report'>;
  answerReadableRows?: boolean;
  checkMovedRows?: boolean;
  requestLimit?: RequestLimit<E>;
  answers?: (c: Context<E>) => boolean;
};

const NOT_SERVED = { error: 'not_found', message: 'Not found.' };

export type RequestLimit<E extends Env> = { maxBytes: number; appliesTo: (c: Context<E>) => boolean };

const limiting = <E extends Env>({ maxBytes, appliesTo }: RequestLimit<E>): MiddlewareHandler<E> => {
  const limited: MiddlewareHandler<E> = bodyLimit({
    maxSize: maxBytes,
    onError: (c) => c.json({ error: 'request_too_large', message: `The body is larger than ${maxBytes} bytes, the most a request may send here.` }, 413),
  });
  // A body a host's middleware has read already is in memory, and hono hands it on: there is nothing left to limit.
  return (c, next) => (appliesTo(c) && !c.req.raw.bodyUsed ? limited(c, next) : next());
};

const answeringOnly =
  <E extends Env>(answers: (c: Context<E>) => boolean): MiddlewareHandler<E> =>
  async (c, next) => {
    if (!answers(c)) return c.json(NOT_SERVED, 404);
    await next();
  };

export const createVexRoutes = <E extends Env>(deps: VexRoutesDeps<E>): Hono<E> => {
  const routes = new Hono<E>();

  routes.use('/api/*', (c, next) =>
    deps.writes.within(
      writeRequestOf((name) => c.req.header(name)),
      () => next(),
    ),
  );

  const mount = (path: string, entities?: readonly string[]): void => {
    if (deps.answers !== undefined) routes.use(path, answeringOnly(deps.answers));
    if (deps.requestLimit !== undefined) routes.use(path, limiting(deps.requestLimit));
    routes.route(
      path,
      vex<E>({
        engine: deps.engine,
        ...(entities !== undefined ? { entities: [...entities] } : {}),
        locked: true,
        getScope: deps.scope,
        getPolicy: deps.policy,
        getPolicyForReach: deps.policyAtReach,
        ...(deps.onExecute !== undefined ? { onExecute: deps.onExecute } : {}),
        mutations: {
          client: deps.db,
          onWrite: deps.writes.report,
          ...(deps.answerReadableRows === true ? { answerReadableRows: true } : {}),
          ...(deps.checkMovedRows === false ? { checkMovedRows: false } : {}),
        },
      }),
    );
  };
  mount('/api/vex');
  for (const [name, resource] of Object.entries(deps.resources ?? {})) {
    mount(`/api/${name}/vex`, 'entities' in resource ? resource.entities : resource);
  }
  return routes;
};

export type QueryWriters = { generateDsl: GenerateDsl; mapToShape: MapToShape };

export type Intent = { intent: string; shape: unknown; context?: Record<string, unknown> };
export type ExistingQuery = { fingerprint: string; context?: Record<string, unknown> };

export type IntentAnswersDeps = {
  adapter: DatabaseAdapter;
  schema: DatabaseSchema;
  cache: CacheBackend;
  behaviors?: ScopeBehaviors;
  vexConfig?: QueryEngineConfig['config'];
  embed?: QueryEngineConfig['embed'];
  upgradedColumns?: QueryEngineConfig['upgradedColumns'];
  upgrader?: QueryEngineConfig['upgrader'];
};

export type AnswerIntent = (
  writers: QueryWriters,
  asked: Intent | ExistingQuery,
  caller: { policy: ScopePolicy; policyAtReach?: (reach: string) => ScopePolicy; scope: Record<string, unknown> },
) => Promise<QueryResponse>;

export const createIntentAnswers = (deps: IntentAnswersDeps): AnswerIntent => {
  const engines = new WeakMap<QueryWriters, Promise<QueryEngine>>();
  const engineFor = (writers: QueryWriters): Promise<QueryEngine> => {
    const kept = engines.get(writers);
    if (kept !== undefined) return kept;
    const { adapter, schema } = deps;
    const created = (async (): Promise<QueryEngine> => {
      const engine = createQueryEngine({
        adapter: { id: adapter.id, compile: adapter.compile, execute: adapter.execute, capabilities: adapter.capabilities, introspect: async () => schema },
        cache: deps.cache,
        generateDsl: writers.generateDsl,
        mapToShape: writers.mapToShape,
        ...(deps.behaviors !== undefined ? { behaviors: deps.behaviors } : {}),
        ...(deps.vexConfig !== undefined ? { config: deps.vexConfig } : {}),
        ...(deps.embed !== undefined ? { embed: deps.embed } : {}),
        ...(deps.upgradedColumns !== undefined && deps.upgrader !== undefined ? { upgradedColumns: deps.upgradedColumns, upgrader: deps.upgrader } : {}),
      });
      await engine.introspect();
      return engine;
    })();
    engines.set(writers, created);
    return created;
  };

  return async (writers, asked, caller) =>
    (await engineFor(writers)).execute(
      'fingerprint' in asked ? { fingerprint: asked.fingerprint, context: asked.context ?? {} } : { intent: asked.intent, shape: asked.shape, context: asked.context ?? {} },
      { scope: caller.scope, scopePolicy: caller.policy, ...(caller.policyAtReach !== undefined ? { policyForReach: caller.policyAtReach } : {}) },
    );
};
