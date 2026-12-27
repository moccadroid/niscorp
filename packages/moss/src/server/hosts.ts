import type { FetchFn } from '@niscorp/nova';
import type { Hono } from 'hono';
import type { VexLive } from '@niscorp/vex';
import { VEX_LIVE_ENV } from '@niscorp/vex/hono';
import { callerScope } from '../artifactory';
import type { RunningManifest, SavedRows } from '../artifactory';
import { createWireFollower } from '../data';
import type { Data, LiveRead } from '../data';
import { createPageRouter } from '../documents';
import type { Identity } from '../identity';
import type { NiscApp, ShellManifest } from '../manifest';
import type { NiscRuntime } from '../runtime';
import { createShellHost } from '../shells';
import type { OwnedShellHost, ShellHost, ShellHostConfig } from '../shells';
import type { Env, MossServer } from './moss-server';
import { ownRequestEnv, sharedLookups } from './routes';
import type { SharedLookup } from './routes';

export type ShellHostsDeps = {
  app: Pick<NiscApp, 'shell' | 'pages' | 'phrases' | 'functions' | 'onSession' | 'runs' | 'phraseKeys' | 'reconcilers'>;
  runtime: Pick<NiscRuntime, 'telemetry' | 'shellIdleMs' | 'shellFrameDelta' | 'endpointTimeoutMs'>;
  identity: Pick<Identity, 'resolve' | 'composeScope'>;
  running: Pick<RunningManifest, 'artifactsFor' | 'sessionArtifacts' | 'draftSavingFor' | 'functionsWritten' | 'readPublished'>;
  // What was saved, as the caller whose scope it is handed.
  savedAs: (scope: Record<string, unknown>) => SavedRows;
  data: Pick<Data, 'answerIntent' | 'fingerprintsFor'>;
  wire: ShellHostConfig['wire'];
  wrapWire: (inner: FetchFn) => FetchFn;
  revokeSessions: ((principal: string) => Promise<void>) | undefined;
};

export type Hosts = {
  shells: ShellHost | undefined;
  // The kept shells of whoever acts for a person: ended, and asked whether one is of these roles and scope still.
  acting: Pick<OwnedShellHost, 'end' | 'isFor'>;
  pageAt: MossServer['page'];
  pages: MossServer['pages'];
  buildForNobody: () => Promise<void>;
  adopt: () => void;
  adoptFor: (principal: string) => void;
  reset: (principal: string) => boolean;
  deliver: (principal: string, channel: string, payload?: unknown) => boolean;
  stop: () => void;
};

const hostConfig = (deps: ShellHostsDeps, shell: ShellManifest, kept: boolean): ShellHostConfig => {
  const { app, runtime, identity, running, data } = deps;
  const callerOf = async (principal: string | null) => {
    const resolved = await identity.resolve(principal);
    return {
      resolved,
      roles: resolved.roles,
      installed: resolved.installed,
      saved: deps.savedAs(identity.composeScope(principal, resolved)),
      replayable: () => data.fingerprintsFor(resolved),
    };
  };
  return {
    composition: async (principal, drafted) => {
      const { resolved, saved, ...caller } = await callerOf(principal);
      const { actsFor } = resolved;
      // Nobody signed in has no rows of their own: they share one `userId`. Whoever acts for a person is shown what
      // the app ships, not what that person made of it.
      const who = { principal, ...caller, ...(principal === null || actsFor !== undefined ? {} : { saved, ...(drafted === undefined ? {} : { drafted }) }) };
      return { ...(actsFor === undefined ? {} : { actsFor, installed: resolved.installed }), roles: resolved.roles, scope: resolved.scope, ...(await running.artifactsFor(shell, who)) };
    },
    artifacts: (principal) => running.sessionArtifacts(principal, () => callerOf(principal)),
    draftSaving: (principal) => running.draftSavingFor(shell, principal, () => callerOf(principal)),
    hooks: {
      ...(shell.inputs !== undefined ? { inputs: shell.inputs } : {}),
      ...(shell.seeds !== undefined ? { seeds: shell.seeds } : {}),
      ...(app.phrases !== undefined ? { phrases: app.phrases } : {}),
      ...(app.functions !== undefined ? { functions: app.functions } : {}),
      ...(app.onSession !== undefined ? { onSession: app.onSession } : {}),
      ...(app.runs !== undefined ? { runs: app.runs } : {}),
      ...(app.reconcilers !== undefined ? { reconcilers: app.reconcilers } : {}),
    },
    ...(app.phraseKeys !== undefined ? { phraseKeys: app.phraseKeys } : {}),
    kept,
    wire: deps.wire,
    wrapWire: deps.wrapWire,
    answerIntent: async (principal, writers, asked) => {
      const resolved = await identity.resolve(principal);
      return data.answerIntent(writers, asked, resolved, callerScope(identity.composeScope(principal, resolved)));
    },
    ...(deps.revokeSessions !== undefined ? { revokeSessions: deps.revokeSessions } : {}),
    ...(runtime.telemetry !== undefined ? { telemetry: runtime.telemetry } : {}),
    limits: {
      ...(runtime.shellIdleMs !== undefined ? { idleMs: runtime.shellIdleMs } : {}),
      ...(runtime.shellFrameDelta !== undefined ? { delta: runtime.shellFrameDelta } : {}),
      ...(runtime.endpointTimeoutMs !== undefined ? { endpointTimeoutMs: runtime.endpointTimeoutMs } : {}),
    },
  };
};

const checkedOnce = (functions: NonNullable<NiscApp['functions']>, written: RunningManifest['functionsWritten']): NonNullable<NiscApp['functions']> => {
  let checked = false;
  return (session) => {
    const given = functions(session);
    if (!checked) {
      written(given);
      checked = true;
    }
    return given;
  };
};

export const buildShellHosts = (deps: ShellHostsDeps): Hosts => {
  const { app } = deps;
  const wired = app.functions === undefined ? deps : { ...deps, app: { ...app, functions: checkedOnce(app.functions, deps.running.functionsWritten) } };
  const pageManifests = app.pages ?? {};
  // The router refuses two pages that could answer one path. It is made before
  // any host: a host starts its idle sweep when it is made, and a refusal after
  // that would leave the sweep running.
  const pageRouter = createPageRouter(pageManifests);
  const shells = app.shell !== undefined ? createShellHost(hostConfig(wired, app.shell, true)) : undefined;
  const pageHosts = new Map(Object.entries(pageManifests).map(([name, manifest]) => [name, createShellHost(hostConfig(wired, manifest, false))]));
  const owned = [...(shells !== undefined ? [shells] : []), ...pageHosts.values()];
  const every = owned.map((made) => made.host);

  return {
    shells: shells?.host,
    acting: { end: (principal, unlessFor) => shells?.end(principal, unlessFor) ?? false, isFor: (principal, who) => shells?.isFor(principal, who) ?? false },
    pageAt: (path) => {
      const matched = pageRouter.match(path);
      if (matched === undefined) return undefined;
      const host = pageHosts.get(matched.name)?.host;
      const manifest = pageManifests[matched.name];
      if (host === undefined || manifest === undefined) return undefined;
      return { name: matched.name, host, inputs: manifest.params === undefined ? {} : { [manifest.params]: matched.params }, ...(manifest.connect === undefined ? {} : { connect: manifest.connect }) };
    },
    pages: Object.entries(pageManifests).map(([name, manifest]) => ({ name, path: manifest.path })),
    buildForNobody: async () => {
      if (app.functions === undefined) deps.running.functionsWritten([]);
      else await every[0]?.snapshot(null, null, { waitMs: 0 });
      // Read again now that the functions are known: a default that calls one the app lacks is left out here, not at a person's shell.
      await deps.running.readPublished();
    },
    adopt: () => {
      for (const made of owned) made.adopt();
    },
    adoptFor: (principal) => {
      for (const made of owned) made.adoptFor(principal);
    },
    // `map`, not `some`: each host is asked, whatever the one before answered.
    reset: (principal) => every.map((host) => host.reset(principal)).includes(true),
    deliver: (principal, channel, payload) => every.map((host) => host.deliver(principal, channel, payload)).includes(true),
    stop: () => {
      for (const made of owned) made.stop();
    },
  };
};

const resultOf = async (response: Response): Promise<unknown> => {
  const body: unknown = await response.json();
  return body !== null && typeof body === 'object' && 'result' in body ? body.result : body;
};

export const createInternalWire =
  (server: Hono<Env>) =>
  (token: string | null, reads: Set<LiveRead> = new Set()): FetchFn => {
    const lookup: SharedLookup = {};
    return async (url, init) => {
      const isVex = url.split('?')[0]?.endsWith('/vex') === true;
      const headers = new Headers(init?.headers);
      // Whichever spelling of the name the endpoint declared, the session's token replaces it.
      if (token !== null) headers.set('authorization', `Bearer ${token}`);
      const request = (live?: VexLive) => {
        const env = ownRequestEnv(live === undefined ? {} : { [VEX_LIVE_ENV]: live });
        // Without a token of the shell's own, each request may name another.
        if (live !== undefined && token !== null) sharedLookups.set(env, lookup);
        return server.request(
          url,
          {
            method: init?.method ?? 'GET',
            headers,
            ...(init?.body !== undefined ? { body: init.body } : {}),
          },
          env,
        );
      };
      // A vex read whose caller can say when to stop (a signal) may keep
      // answering. The follower rides the in-process request's env, where no
      // network request can put one.
      const follower = isVex && init?.signal !== undefined ? createWireFollower({ signal: init.signal, request, resultOf, reads }) : undefined;
      const res = await (follower === undefined ? request() : follower.ask());
      if (!isVex || !res.ok) {
        follower?.end();
        return res;
      }
      const result = await resultOf(res);
      follower?.handedOver(result);
      return {
        ok: res.ok,
        status: res.status,
        json: () => Promise.resolve(result),
        text: () => Promise.resolve(JSON.stringify(result)),
        ...(follower === undefined ? {} : { onChange: follower.onChange }),
      };
    };
  };
