import { Hono } from 'hono';
import { SESSIONS_TABLE, createIdentity, identityTold, isHeaderName, rememberSessions, sessionRevokerOf, sessionVerifierOf, sessionsRemainingMs } from '../identity';
import type { Identity, RememberedSessions } from '../identity';
import { POINTER_TABLE, createData, featureTablesOf, startAging } from '../data';
import type { Data } from '../data';
import { SAVE_ENTRIES, SAVE_ROW_RULES, TOUCH_EVERY_MS, createRunningManifest, savedRowsOver } from '../artifactory';
import type { RunningManifest, SavedRowsOf } from '../artifactory';
import { receiveManifest } from '../manifest';
import type { NiscApp } from '../manifest';
import type { NiscRuntime, SessionVerifier } from '../runtime';
import { DEFAULT_REVALIDATE_MS, createSocket, visitorReader } from '../socket';
import type { ReadVisitor, Socket } from '../socket';
import type { Env, MossServer } from './moss-server';
import { composeWireWraps, emptyRegister, startFeatures } from './features';
import { buildShellHosts, createInternalWire } from './hosts';
import type { Hosts } from './hosts';
import type { MechanismReport } from '../liveness';
import { mountRoutes, operatorPrefix } from './routes';
import { buildSignals } from './signals';

export const createServerWith = async (app: NiscApp, runtime: NiscRuntime, dataOf: (app: NiscApp, runtime: NiscRuntime) => Promise<Data>): Promise<MossServer> => {
  // This and the verifier below refuse before a table is created.
  receiveManifest(app);
  if (runtime.ipHeader !== undefined && (typeof runtime.ipHeader !== 'string' || !isHeaderName(runtime.ipHeader))) {
    throw new Error(
      'moss: `runtime.ipHeader` is the name of the header the proxy in front of this server writes the visitor’s IP into, such as "x-real-ip". ' +
        `${JSON.stringify(runtime.ipHeader)} is not a header name. Left out, the IP is the address at the other end of the socket.`,
    );
  }

  const largest = runtime.vexMaxRequestBytes;
  if (largest !== undefined && !(largest === Infinity || (Number.isSafeInteger(largest) && largest > 0))) {
    throw new Error(
      `moss: \`runtime.vexMaxRequestBytes\` is ${String(largest)}. It is the largest body a request to the vex routes may send: ` +
        'a whole number of bytes above 0, `Infinity` for no limit, or left out for 1 MiB.',
    );
  }

  if (runtime.vexOverNetwork !== undefined && typeof runtime.vexOverNetwork !== 'boolean') {
    throw new Error('moss: `runtime.vexOverNetwork` is `false`, and the vex routes answer only what the server asks itself, or `true` or left out, and they answer everybody.');
  }

  const session = sessionVerifierOf(runtime);
  const revokeSessions = sessionRevokerOf(runtime);

  const data = await dataOf(app, runtime);

  return assembleServer({ app, runtime, session, revokeSessions, data });
};

export const createServer = (app: NiscApp, runtime: NiscRuntime): Promise<MossServer> => createServerWith(app, runtime, buildData);

// What a caller reads and writes of what was saved is moss's to say, wherever a
// policy is compiled: for moss's own entries, and for an app whose charter
// grants the two tables.
const rowRulesBeside = (behaviors: NiscApp['behaviors']): typeof SAVE_ROW_RULES => {
  const declared = Object.keys(SAVE_ROW_RULES).filter((table) => Object.hasOwn(behaviors ?? {}, table));
  if (declared.length > 0) {
    throw new Error(
      `moss: the app’s \`behaviors\` say what a caller reads and writes of ${declared.map((table) => `"${table}"`).join(' and ')}. ` +
        'Those rows are whoever saved them: moss keeps every read and write of them to the caller’s own, and an app does not say otherwise.',
    );
  }
  return SAVE_ROW_RULES;
};

const buildData = (app: NiscApp, runtime: NiscRuntime): Promise<Data> =>
  createData({
    pool: runtime.pool,
    db: runtime.db,
    cache: runtime.cache,
    vexConfig: runtime.vexConfig,
    vexRows: runtime.vexRows,
    embed: runtime.embed,
    views: app.views,
    viewExtensions: app.viewExtensions,
    migrations: runtime.migrations,
    migrationsAhead: runtime.migrationsAhead,
    storesSessions: runtime.session === 'sessions',
    featureTables: featureTablesOf(app),
    tables: runtime.tables,
    grammars: app.grammars,
    upgradedColumns: app.upgradedColumns,
    charter: app.charter,
    behaviors: app.behaviors,
    rowRules: rowRulesBeside(app.behaviors),
    telemetry: runtime.telemetry,
    answerReadableRows: runtime.answerReadableRows,
    checkMovedRows: runtime.checkMovedRows,
  });

export type ServerDeps = {
  app: NiscApp;
  runtime: NiscRuntime;
  session: SessionVerifier;
  revokeSessions: ((principal: string) => Promise<void>) | undefined;
  data: Data;
};

type Stop = () => void | Promise<void>;

const stopAll = async (stops: readonly Stop[]): Promise<void> => {
  await Promise.all(stops.map(async (stop) => stop()));
};

export const assembleServer = async (deps: ServerDeps): Promise<MossServer> => {
  const stops: Stop[] = [];
  try {
    return await assemble(deps, stops);
  } catch (error) {
    await stopAll(stops);
    throw error;
  }
};

// A principal that acts for a person comes with a credential of the feature that made it. A session that names one was
// signed in under a name somebody chose.
const refusingActing =
  (session: SessionVerifier, identity: Pick<Identity, 'isActing'>): SessionVerifier =>
  async (token) => {
    const principal = await session(token);
    return principal !== null && identity.isActing(principal) ? null : principal;
  };

const assemble = async ({ app, runtime, session: given, revokeSessions, data }: ServerDeps, stops: Stop[]): Promise<MossServer> => {
  const saved = savedRowsOver(await data.artifactEntries(SAVE_ENTRIES, SAVE_ROW_RULES), data.grammars);
  const running = await buildRunningManifest(app, data, saved);
  stops.push(running.stop);
  stops.push(data.stop);
  if (runtime.artifactsUnusedMs !== undefined) {
    // An artifact in use is stamped once an hour: a limit under two of those would delete what is open.
    if (!Number.isSafeInteger(runtime.artifactsUnusedMs) || runtime.artifactsUnusedMs < 2 * TOUCH_EVERY_MS) {
      throw new Error(
        'moss: `runtime.artifactsUnusedMs` is how long what a person generated may go unused before it is deleted: ' +
          `a whole number of milliseconds, at least ${2 * TOUCH_EVERY_MS} (two hours), or left out, and nothing is deleted.`,
      );
    }
    stops.push(startAging(runtime.pool, runtime.artifactsUnusedMs, { sinceStart: runtime.artifactsUnusedSinceStart === true }));
  }

  const identity = buildIdentity(app, runtime, data);
  stops.push(identity.stop);
  stops.push(identity.stopTold);
  const session = refusingActing(given, identity);
  const remembered = rememberedOf(runtime, session);
  const lookUp = remembered?.lookUp ?? session;
  // The socket is built last: a sign-out before then has no connection to ask about.
  const sockets: { askAbout: (principal: string) => Promise<void> } = { askAbout: async () => {} };
  const sessionsEnded = (principal: string): void => {
    remembered?.forgetPrincipal(principal);
    void sockets.askAbout(principal);
  };

  const server = new Hono<Env>();
  // Filled by the features as they start, after this: its members are read
  // when they are used, not when they are handed on.
  const registered = emptyRegister();
  mountRoutes(server, {
    app,
    session: lookUp,
    credentials: registered.credentials,
    identity,
    running,
    data,
    ...(runtime.vexMaxRequestBytes !== undefined ? { vexMaxRequestBytes: runtime.vexMaxRequestBytes } : {}),
    ...(runtime.vexOverNetwork !== undefined ? { vexOverNetwork: runtime.vexOverNetwork } : {}),
  });

  const wire = createInternalWire(server);
  const hosts = buildShellHosts({
    app,
    runtime,
    identity,
    running,
    data,
    savedAs: saved.of,
    wire,
    wrapWire: composeWireWraps(registered),
    revokeSessions: endingSessions(revokeSessions, remembered, sessionsEnded),
  });
  stops.push(hosts.stop);

  const signals = buildSignals({
    fabric: runtime.fabric,
    identity,
    reset: hosts.reset,
    adopt: hosts.adoptFor,
    adoptAll: hosts.adopt,
    deliver: hosts.deliver,
    forgetSessions: sessionsEnded,
  });

  running.onChange(() => {
    // Before the adopt, which resolves each principal again.
    identity.invalidateAll();
    hosts.adopt();
  });
  running.onChangeFor(signals.adopt);

  const operator = operatorPrefix(runtime);
  // The features mount their routes before the operator prefix is mounted: a
  // prefix's routes are taken when it is mounted.
  const pageNameAt = (path: string): string | undefined => hosts.pageAt(path)?.name;
  const { shells, acting } = hosts;
  await startFeatures(app.features ?? [], { app, runtime, server, operator, registered, identity, shells, acting, pageNameAt, wire, running, data });
  server.route('/operator', operator);
  subscribeReactions({ app, onWrite: data.onWrite, deliver: signals.deliver });

  // Watched only once the features have started: a set of actions a feature
  // hands over while it starts moves nobody's pointer.
  const pointer = running.watch();
  if (pointer !== undefined) stops.push(data.changes.watch([POINTER_TABLE], pointer.told));
  // After the pointer is watched: read before it, a publish another process
  // made while the features started would be neither read nor followed.
  await running.readPublished();

  const visitorOf = visitorReader({ ipHeader: runtime.ipHeader, headers: app.visitor?.headers });
  const socket = buildSocket({ runtime, session, identity, running, hosts, visitorOf, ...(remembered !== undefined ? { remembered } : {}) });
  stops.push(socket.stop);
  sockets.askAbout = socket.askAbout;
  if (runtime.session === 'sessions') stops.push(data.changes.watch([SESSIONS_TABLE], socket.sessionsTold));

  return Object.assign(server, {
    socket,
    visitorOf,
    principalOf: async (token: string) => lookUp(token),
    page: hosts.pageAt,
    pages: hosts.pages,
    neverFramed: (path: string) => registered.neverFramed.includes(hosts.pageAt(path)?.name ?? ''),
    checkFunctions: hosts.buildForNobody,
    ...(hosts.shells !== undefined ? { shells: hosts.shells } : {}),
    refresh: running.refresh,
    replaceActions: running.replace,
    replaceEntries: running.replaceEntries,
    actions: running.actions,
    defaults: (publisher: string) => {
      if (typeof publisher !== 'string' || publisher === '') {
        throw new Error('moss: `defaults` is handed who publishes. What is published is everybody’s, and who published it is kept with it.');
      }
      return running.publishedArtifacts(saved.published(publisher), async () => {
        const resolved = await identity.resolve(publisher);
        return { roles: resolved.roles, replayable: () => data.fingerprintsFor(resolved) };
      });
    },
    catalogOf: async (principal: string | null) => {
      const resolved = await identity.resolve(principal);
      return running.catalogFor(resolved.roles, resolved.installed);
    },
    policyForRoles: data.policyForRoles,
    charterReport: () => running.report().charter,
    close: () => stopAll(stops),
    changes: data.changes,
    liveness: () => ({
      heard: data.changes.heard(),
      rows: data.rowsStats(),
      ...(runtime.session === 'sessions' ? { sessions: socket.sessionsReport() } : {}),
      ...(pointer !== undefined ? { pointer: pointer.report() } : {}),
      identity: identity.toldReport(),
    }),
    executeAs: data.executeAs,
    executeAsOrThrow: data.executeAsOrThrow,
    identity: async (principal: string | null) => {
      const resolved = await identity.resolve(principal);
      return { roles: resolved.roles, scope: resolved.scope, ...(resolved.installed !== undefined ? { installed: resolved.installed } : {}) };
    },
    invalidateTag: signals.invalidateTag,
    invalidateIdentity: signals.invalidateIdentity,
    nudge: signals.nudge,
    ...(identity.roster !== undefined ? { identities: identity.roster } : {}),
  });
};

export const buildRunningManifest = async (
  app: NiscApp,
  data: Pick<Data, 'grants' | 'views' | 'dropOnChange' | 'pointer' | 'askEntriesFirst' | 'vexEntry' | 'compileQuery'>,
  saved?: Pick<SavedRowsOf, 'of' | 'published'>,
): Promise<RunningManifest> => {
  const running = createRunningManifest({
    shipped: app,
    grants: data.grants,
    views: data.views,
    pointer: { read: data.pointer.read, move: data.pointer.move },
    shells: [...(app.shell !== undefined ? [app.shell] : []), ...Object.values(app.pages ?? {})],
    ...(saved !== undefined ? { published: saved.published().inForce, reads: { written: data.vexEntry, compile: data.compileQuery, savedOf: saved.of } } : {}),
    // Only where the app names upgradedColumns: vex refuses some reads of those when it compiles a read, and a seeded
    // read is otherwise first compiled at its first replay. An app that names none boots as before.
    ...(app.upgradedColumns !== undefined ? { compileSeeded: data.compileQuery } : {}),
  });
  data.dropOnChange(running.onChange);
  data.askEntriesFirst({ get: running.cacheEntry, entries: running.cacheEntries });
  // Asked here, which compiles them: a boot refuses an entry vex cannot run.
  await running.cacheEntries();
  return running;
};

const buildIdentity = (
  app: Pick<NiscApp, 'identity' | 'assignments' | 'scope'>,
  runtime: Pick<NiscRuntime, 'identityMax' | 'identityIdleMs' | 'identityRevalidateMs' | 'sessionRevalidateMs'>,
  data: Pick<Data, 'executeAs' | 'changes' | 'tablesRead'>,
): Identity & { stopTold: () => void; toldReport: () => MechanismReport } => {
  const chosen = runtime.identityRevalidateMs;
  if (chosen !== undefined && !(typeof chosen === 'number' && chosen >= 0)) {
    throw new Error(
      `moss: \`runtime.identityRevalidateMs\` is ${String(chosen)}. It is how long a resolved identity is kept before it is resolved again: ` +
        'a number of milliseconds, `0` to keep it until `invalidateIdentity`, `invalidateTag` or `identityIdleMs`, or left out for `sessionRevalidateMs`.',
    );
  }
  const told = identityTold(app.identity?.tables ?? [], data);
  const identity = createIdentity({
    seam: app.identity,
    assignments: app.assignments,
    scope: app.scope,
    readAs: (role, fingerprint, scope) => {
      told.read(fingerprint);
      return data.executeAs(role, fingerprint, {}, scope);
    },
    max: runtime.identityMax,
    idleMs: runtime.identityIdleMs,
    revalidateMs: chosen ?? runtime.sessionRevalidateMs ?? DEFAULT_REVALIDATE_MS,
  });
  told.forget(identity.invalidateAll);
  return Object.assign(identity, { stopTold: told.stop, toldReport: told.report });
};

const rememberedOf = (runtime: Pick<NiscRuntime, 'sessionRememberMs'>, session: SessionVerifier): RememberedSessions | undefined => {
  const forMs = runtime.sessionRememberMs;
  if (forMs === undefined || forMs === 0) return undefined;
  if (typeof forMs !== 'number' || !Number.isFinite(forMs) || forMs < 0) {
    throw new Error(
      `moss: \`runtime.sessionRememberMs\` is ${String(forMs)}. It is how long this process takes a token it verified as verified again without asking: ` +
        'a few thousand milliseconds, or left out (or `0`), and every request asks.',
    );
  }
  return rememberSessions({ verify: session, forMs });
};

// Ended once the store has been told: an ask before that read the row that
// was still there. With a verifier of the app's own there is no store of
// moss's to tell, and its remembered tokens are forgotten all the same.
const endingSessions = (
  revoke: ((principal: string) => Promise<void>) | undefined,
  remembered: RememberedSessions | undefined,
  ended: (principal: string) => void,
): ((principal: string) => Promise<void>) | undefined =>
  revoke === undefined && remembered === undefined
    ? undefined
    : async (principal) => {
        try {
          await revoke?.(principal);
        } finally {
          ended(principal);
        }
      };

export type SocketDeps = {
  runtime: Pick<
    NiscRuntime,
    'pool' | 'session' | 'sessionRevalidateMs' | 'fabric' | 'anonymousShellMax' | 'anonymousShellMaxPerIp' | 'telemetry' | 'origins' | 'socketCompression' | 'socketMaxMessageBytes'
  >;
  session: SessionVerifier;
  identity: Pick<Identity, 'resolve'>;
  running: Pick<RunningManifest, 'catalogFor'>;
  hosts: Pick<Hosts, 'shells' | 'pageAt'>;
  visitorOf: ReadVisitor;
  remembered?: RememberedSessions;
};

export const buildSocket = ({ runtime, session, identity, running, hosts, visitorOf, remembered }: SocketDeps): Socket => {
  const socket = createSocket({
    session,
    catalog: async (principal) => {
      const resolved = await identity.resolve(principal);
      return running.catalogFor(resolved.roles, resolved.installed);
    },
    ...(hosts.shells !== undefined ? { shells: hosts.shells } : {}),
    page: hosts.pageAt,
    revalidateMs: runtime.sessionRevalidateMs ?? DEFAULT_REVALIDATE_MS,
    ...(runtime.anonymousShellMax !== undefined ? { anonymousShellMax: runtime.anonymousShellMax } : {}),
    ...(runtime.anonymousShellMaxPerIp !== undefined ? { anonymousShellMaxPerIp: runtime.anonymousShellMaxPerIp } : {}),
    readVisitor: visitorOf,
    ...(remembered !== undefined ? { remembered } : {}),
    ...(runtime.telemetry !== undefined ? { telemetry: runtime.telemetry } : {}),
    ...(runtime.origins !== undefined ? { origins: runtime.origins } : {}),
    // moss's own sessions are told by the database when they are written: asked about each minute only while it is not.
    ...(runtime.session === 'sessions' ? { sessionsLastMs: (tokens: readonly string[]) => sessionsRemainingMs(runtime.pool, tokens), sweepsUnheard: true } : {}),
  });
  return Object.assign(socket, {
    transport: {
      ...(runtime.socketCompression !== undefined ? { compression: runtime.socketCompression } : {}),
      ...(runtime.socketMaxMessageBytes !== undefined ? { maxMessageBytes: runtime.socketMaxMessageBytes } : {}),
    },
  });
};

export type ReactionDeps = {
  app: Pick<NiscApp, 'reactions'>;
  onWrite: Data['onWrite'];
  deliver: (principal: string, channel: string, payload?: unknown) => boolean;
};

export const subscribeReactions = ({ app, onWrite, deliver }: ReactionDeps): void => {
  const reactions = app.reactions;
  if (reactions === undefined) return;
  onWrite((event) => {
    const tools = { deliver };
    for (const write of event.writes) {
      if (write.rows.length === 0) continue;
      for (const reaction of reactions) {
        if (reaction.table !== write.table || (reaction.op !== undefined && reaction.op !== write.op)) continue;
        try {
          reaction.run({ fingerprint: event.fingerprint, table: write.table, op: write.op, count: write.rows.length, scope: event.scope }, tools);
        } catch (err) {
          console.error('[moss:reactions]', err);
        }
      }
    }
  });
};
