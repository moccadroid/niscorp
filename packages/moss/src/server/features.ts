import type { Hono } from 'hono';
import { shellIdle } from '@niscorp/nova';
import type { FetchFn, Shell } from '@niscorp/nova';
import type { OwnedActions, RunningManifest } from '../artifactory';
import type { Data } from '../data';
import type { Feature, FeatureSeams } from '../feature';
import type { Identity } from '../identity';
import { endlessChains, layoutMisfits, refusalOf } from '../manifest';
import type { KitComponents, NiscApp } from '../manifest';
import type { NiscRuntime } from '../runtime';
import { wholeShellOf } from '../shells';
import type { ShellHost } from '../shells';
import type { FeatureCredential } from './routes';
import type { Env } from './moss-server';

export type Registered = {
  credentials: FeatureCredential[];
  wireWraps: ((inner: FetchFn) => FetchFn)[];
  neverFramed: string[];
};

export const emptyRegister = (): Registered => ({ credentials: [], wireWraps: [], neverFramed: [] });

export const composeWireWraps =
  (registered: Registered) =>
  (inner: FetchFn): FetchFn =>
    registered.wireWraps.reduce((wire, wrap) => wrap(wire), inner);

export type SeamDeps = {
  app: Pick<NiscApp, 'charter' | 'shell'>;
  runtime: Pick<NiscRuntime, 'telemetry'>;
  server: Hono<Env>;
  operator: Hono<Env>;
  registered: Registered;
  identity: Pick<Identity, 'resolve' | 'scopeValuesFor' | 'addActing'>;
  shells: Pick<ShellHost, 'session'> | undefined;
  endShellOf: (principal: string) => void;
  wire: (token: string) => FetchFn;
  running: Pick<RunningManifest, 'catalogFor' | 'actions' | 'claim' | 'verify' | 'addCatalogFilter'>;
  data: Pick<Data, 'ownEntries' | 'grammars' | 'upgradeStore' | 'fingerprints' | 'fingerprintsFor' | 'onWrite'>;
};

export const seamsOf = (feature: Pick<Feature, 'name'>, { app, runtime, server, operator, registered, identity, shells, endShellOf, wire, running, data }: SeamDeps): FeatureSeams => {
  const actions = running.claim(feature.name, `the feature "${feature.name}"`);
  return seamsFor(feature, actions, { app, runtime, server, operator, registered, identity, shells, endShellOf, wire, running, data });
};

// What a shell was built with stays what it runs with: its actions, its functions, the roles and scope they are told. So
// a principal whose roles or scope are others now gets a new one, before anything more is done in the old.
const shellOpener = (feature: Pick<Feature, 'name'>, { identity, shells, endShellOf }: Pick<SeamDeps, 'identity' | 'shells' | 'endShellOf'>): FeatureSeams['openShell'] => {
  const builtFor = new WeakMap<Shell, string>();
  return async (token, principal) => {
    if (shells === undefined) throw new Error(`moss: the feature "${feature.name}" opens the app’s shell, and the manifest has none.`);
    const who = await identity.resolve(principal);
    if (who.actsFor === undefined) return undefined;
    const now = JSON.stringify([who.memoKey, who.scope]);
    const kept = await shells.session(token, principal);
    const was = builtFor.get(wholeShellOf(kept.shell));
    const renewed = was !== undefined && was !== now;
    if (renewed) endShellOf(principal);
    const session = renewed ? await shells.session(token, principal) : kept;
    const shell = wholeShellOf(session.shell);
    builtFor.set(shell, now);
    // Nobody is shown what is drawn: it is there so the shell does not fall asleep while it is used.
    const connection = { send: (): void => undefined, close: (): void => undefined };
    session.attach(connection);
    return { shell: session.shell, renewed, idle: (waitMs) => shellIdle(shell, { waitMs }), dispatch: session.dispatch, leave: () => session.detach(connection) };
  };
};

const kitOf = (app: Pick<NiscApp, 'shell'>): KitComponents => new Map(Object.entries(app.shell?.components ?? {}).map(([name, contract]) => [name, { propsSchema: contract.meta?.propsSchema }]));

const seamsFor = (feature: Pick<Feature, 'name'>, owned: OwnedActions, { app, runtime, server, operator, registered, identity, shells, endShellOf, wire, running, data }: SeamDeps): FeatureSeams => ({
  mountRoutes: (routes) => {
    server.route('/', routes);
  },
  mountOperatorRoutes: (routes) => {
    operator.route('/', routes);
  },
  registerCredential: (prefix, principalOf) => {
    registered.credentials.push({ prefix, principalOf });
  },
  addActing: identity.addActing,
  openShell: shellOpener(feature, { identity, shells, endShellOf }),
  endShell: endShellOf,
  neverFramed: (path) => {
    registered.neverFramed.push(path);
  },
  wireOf: wire,
  resolveIdentity: identity.resolve,
  scopeOf: identity.scopeValuesFor,
  grantedActionIds: (roles, installed) => running.catalogFor(roles, installed).ids,
  actions: running.actions,
  replaceActions: owned.replace,
  refusalOf: (actions) => refusalOf(running.verify(actions), 'refresh'),
  setActionsLoader: owned.setLoader,
  addCatalogFilter: running.addCatalogFilter,
  charter: app.charter,
  components: app.shell?.components ?? {},
  layoutMisfits: (layout) => layoutMisfits(layout, kitOf(app)),
  endlessChains,
  ownEntries: (entries) => data.ownEntries(feature.name, entries),
  grammars: data.grammars,
  upgradeStore: (store) => data.upgradeStore(feature.name, store),
  fingerprints: data.fingerprints,
  fingerprintsFor: async (principal) => data.fingerprintsFor(await identity.resolve(principal)),
  onWrite: data.onWrite,
  telemetry: runtime.telemetry,
  wrapWire: (wrap) => {
    registered.wireWraps.push(wrap);
  },
});

export const startFeatures = async (features: readonly Feature[], deps: SeamDeps): Promise<void> => {
  for (const feature of features) await feature.start(seamsOf(feature, deps));
};
