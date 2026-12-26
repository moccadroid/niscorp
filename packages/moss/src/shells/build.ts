import { ErrorCodes, createComponentRegistry, createLayoutStore, createShell } from '@niscorp/nova';
import type { CanvasConfig, FunctionHandler, NovaError, PublicActionRuntime, Reconciler, Shell } from '@niscorp/nova';
import { isRecord } from '@niscorp/nova/reflect';
import { evaluate } from '@niscorp/prism';
import type { LiveRead } from '../data';
import { functionsIn } from '../manifest';
import type { CanvasSeed, ShellCanvas } from '../manifest';
import { spanClock } from '../runtime';
import { noDraft } from './draft';
import { functionSessionFor, instrumentFunctions } from './sessions';
import type { ShellRef } from './sessions';
import { keepGranted, layoutsOf, whoOf, withLayoutInPlace } from './host-state';
import type { HostState, Live, ShellFunctions } from './host-state';
import { follow } from './stream';
import type { ShellOpening } from './types';

const whole = new WeakMap<Shell, Shell>();

const refuse =
  (member: string) =>
  (): never => {
    throw new Error(
      `moss: ${member} was called on a session's shell. It changes what the shell is made of without moss: ` +
        'what it adds is not verified, is in nobody\'s catalog, and is gone when the shell is rebuilt. ' +
        'Code that means to do that takes the whole shell: `unverifiedShell(session)`, from `@niscorp/moss/unverified`.',
    );
  };

// Where an action's layout is kept is moss's own: app code reads a definition as it was written.
const runtimeAsWritten = (runtime: PublicActionRuntime, store: Shell['layoutStore']): PublicActionRuntime => ({
  get instance() {
    return runtime.instance;
  },
  get definition() {
    return withLayoutInPlace(runtime.definition, store);
  },
  getData: runtime.getData,
  setData: runtime.setData,
  render: runtime.render,
  onDataChange: runtime.onDataChange,
  onStatusChange: runtime.onStatusChange,
});

const sessionShellOf = (shell: Shell): Shell => {
  const guarded: Shell = {
    ...shell,
    layoutStore: { ...shell.layoutStore, set: refuse('layoutStore.set'), delete: refuse('layoutStore.delete') },
    getRuntime: (instanceId) => {
      const runtime = shell.getRuntime(instanceId);
      return runtime === undefined ? undefined : runtimeAsWritten(runtime, shell.layoutStore);
    },
    registerAction: refuse('registerAction'),
    removeAction: refuse('removeAction'),
    addCanvas: refuse('addCanvas'),
    removeCanvas: refuse('removeCanvas'),
    setCanvasLayout: refuse('setCanvasLayout'),
    setLayout: refuse('setLayout'),
    setPhrases: refuse('setPhrases'),
    dispose: refuse('dispose'),
  };
  whole.set(guarded, shell);
  whole.set(shell, shell);
  return guarded;
};

export const wholeShellOf = (sessionShell: Shell): Shell => {
  const shell = whole.get(sessionShell);
  if (shell === undefined) throw new Error('moss: this is not the shell of a session moss built.');
  return shell;
};

const today = (): string => new Date().toISOString().slice(0, 10);

const mountedCanvases = (
  declared: readonly ShellCanvas[],
  granted: ReadonlySet<string>,
  inputs: Record<string, Record<string, unknown>>,
  given: ShellOpening['inputs'],
): CanvasConfig[] =>
  declared.map((canvas) => {
    const declared = canvas.initial;
    const candidates = declared === undefined ? [] : Array.isArray(declared) ? declared : [declared];
    const seed = candidates.find((c) => granted.has(typeof c === 'string' ? c : c.action));
    if (seed === undefined) {
      const { initial: _dropped, ...rest } = canvas;
      return rest;
    }
    const action = typeof seed === 'string' ? seed : seed.action;
    const staticInput = typeof seed === 'string' ? {} : (seed.input ?? {});
    const withFragments = typeof seed === 'string' ? undefined : seed.with;
    return {
      ...canvas,
      initial: { action, input: { ...staticInput, ...(inputs[canvas.id] ?? {}), ...(given?.[canvas.id] ?? {}) }, ...(withFragments !== undefined ? { with: withFragments } : {}) },
    };
  });

const seedCanvases = (
  live: Live,
  declaredSeeds: Promise<Record<string, CanvasSeed[]>> | Record<string, CanvasSeed[]> | undefined,
  granted: ReadonlySet<string>,
): void => {
  if (declaredSeeds === undefined) return;
  live.seeded = Promise.resolve(declaredSeeds)
    .then((byCanvas) => {
      if (live.ended) return;
      for (const [canvasId, seeds] of Object.entries(byCanvas ?? {})) {
        for (const seed of seeds) {
          const action = typeof seed === 'string' ? seed : seed.action;
          if (!granted.has(action)) continue;
          const input = typeof seed === 'string' ? undefined : seed.input;
          const withFragments = typeof seed === 'string' ? undefined : seed.with;
          try {
            // Not a navigation: `back` must not undo the screen somebody arrives on.
            live.shell.push(canvasId, action, input, withFragments, { history: false });
          } catch (error) {
            console.error(`[moss/shells] the seed "${action}" on canvas "${canvasId}" could not be pushed, and was skipped:`, error);
          }
        }
      }
    })
    .catch((error: unknown) => {
      console.error('[moss/shells] the seeds of a shell could not be derived, and none was pushed:', error);
    });
};

// Names as a definition has them, and codes. An error's message can quote a row, and the id of an action that is not
// there can be read from one: neither is logged.
const LOGGED_FIELDS = ['prism', 'op', 'path', 'prop', 'component', 'ref', 'name', 'channel', 'hook', 'endpoint', 'status', 'actionId', 'fragmentId'] as const;
const MAX_LINES_LOGGED = 100;

const idsOf = (failures: unknown): string[] =>
  Array.isArray(failures) ? failures.flatMap((failure: unknown) => (isRecord(failure) && typeof failure['id'] === 'string' ? [failure['id']] : [])) : [];

const namesIn = (context: Record<string, unknown>): string[] => [
  ...LOGGED_FIELDS.flatMap((field) => {
    const value = context[field];
    return typeof value === 'string' || typeof value === 'number' ? [`${field}=${JSON.stringify(value)}`] : [];
  }),
  ...idsOf(context['failures']).map((id) => `definition=${JSON.stringify(id)}`),
];

const createErrorLog = (thrownByApp: WeakSet<object>): ((error: NovaError) => void) => {
  const logged = new Set<string>();
  return (error) => {
    const { code, context = {} } = error;
    const codeOnly = code === ErrorCodes.unknownAction || thrownByApp.has(error);
    const line = [code, ...(codeOnly ? [] : namesIn(context))].join(' ');
    if (logged.has(line) || logged.size >= MAX_LINES_LOGGED) return;
    logged.add(line);
    console.error(`[moss/shells] a screen reported ${line}`);
  };
};

export type BuildRequest = {
  token: string | null;
  principal: string | null;
  opening?: ShellOpening;
  reset: boolean;
  wanted: () => boolean;
};

export const buildShell = async (host: HostState, asked: BuildRequest): Promise<Live | undefined> => {
  const { config, emit, kept, delta } = host;
  const { hooks } = config;
  const { token, principal, opening, reset, wanted } = asked;
  const buildClock = emit === undefined ? undefined : spanClock();
  const made = await config.composition(principal);
  if (!wanted()) return undefined;
  const ids = Object.keys(made.actions);
  const person = made.actsFor ?? principal;
  const granted = new Set(ids);
  const inputs = (await hooks.inputs?.({ principal: person, actions: ids, roles: made.roles, identity: made.scope, wire: config.wire(token) })) ?? {};
  if (!wanted()) return undefined;
  const canvases = mountedCanvases(made.canvases, granted, inputs, opening?.inputs);

  const reads = new Set<LiveRead>();
  const wire = config.wrapWire === undefined ? config.wire(token, reads) : config.wrapWire(config.wire(token, reads));
  const userId = person ?? 'anonymous';

  const registry = createComponentRegistry();
  for (const [name, contract] of Object.entries(made.components)) registry.register(name, contract);

  const shellRef: ShellRef = {};
  const session = functionSessionFor(host, { principal, person, roles: made.roles, scope: made.scope, actions: ids, visitor: opening?.visitor ?? null }, wire, shellRef);

  const phrases = (await hooks.phrases?.({ principal: person, identity: made.scope, wire: config.wire(token) })) ?? {};
  if (!wanted()) return undefined;

  // No await between here and `shellRef.shell = shell`: app code defers its
  // first touch of `session.shell` by a microtask, which has to find the shell
  // there and still land before the shell's mount calls answer.
  const handlers: Record<string, FunctionHandler> = {};
  const descriptions: Record<string, string> = {};
  for (const { id, description, execute } of functionsIn(hooks.functions?.(session) ?? [])) {
    handlers[id] = execute;
    if (description !== '') descriptions[id] = description;
  }
  const functions: ShellFunctions = { all: emit === undefined ? handlers : instrumentFunctions(handlers, emit, principal), granted: {}, descriptions };
  keepGranted(functions, made.grantedFunctions);
  if (kept) hooks.onSession?.(session);

  const layoutStore = createLayoutStore();
  for (const [refId, node] of Object.entries(made.layoutStore ?? {})) layoutStore.set(refId, node);

  // A reconciler is app code: it is handed the shell `session.shell` is, which refuses what would change what the
  // shell is made of. A mount can reconcile while the shell is still being made, so the guarded shell is made on demand.
  let guarded: Shell | undefined;
  const guardedOf = (shell: Shell): Shell => (guarded ??= sessionShellOf(shell));
  const thrownByApp = new WeakSet<object>();
  const reconcilers: Record<string, Reconciler> = {};
  for (const [name, reconcile] of Object.entries(hooks.reconcilers ?? {})) {
    reconcilers[name] = (reconciled, canvasId, desired, options) => {
      try {
        return reconcile(guardedOf(reconciled), canvasId, desired, options);
      } catch (error) {
        // It is handed rows, and can throw an error of nova's that names one.
        if (isRecord(error)) thrownByApp.add(error);
        throw error;
      }
    };
  }

  // Two builds from one seed mint the same instance ids: the shell a document
  // was rendered from, and the one the socket builds a moment later for the
  // same visitor.
  let minted = 0;
  const idSeed = opening?.seed;
  const shell = createShell({
    registry,
    canvases,
    layoutStore,
    ...(idSeed === undefined ? {} : { instanceIdFn: () => `act-${idSeed}-${(minted += 1)}` }),
    ...(made.frame !== undefined ? { canvasLayout: made.frame } : {}),
    actions: { ...made.actions },
    ...(made.fragments !== undefined ? { fragments: { ...made.fragments } } : {}),
    transform: (config, source) =>
      evaluate(config, source !== null && typeof source === 'object' && !Array.isArray(source) ? { ...source, userId, today: today() } : source),
    fetch: wire,
    onError: createErrorLog(thrownByApp),
    functions: functions.granted,
    ...(hooks.reconcilers === undefined ? {} : { reconcilers }),
    ...(config.limits?.endpointTimeoutMs === undefined ? {} : { endpointTimeoutMs: config.limits.endpointTimeoutMs }),
    // An empty book is left out: nova runs its phrase pass whenever one is given.
    ...(Object.keys(phrases).length === 0 ? {} : { phrases }),
    ...(config.phraseKeys === undefined ? {} : { phraseKeys: config.phraseKeys }),
  });
  const sessionShell = guardedOf(shell);
  shellRef.shell = shell;
  shellRef.sessionShell = sessionShell;

  const live: Live = {
    shell,
    sessionShell,
    actionIds: granted,
    entries: made.entries,
    layouts: layoutsOf(made),
    slottedCanvases: new Set(made.slottedCanvases),
    functions,
    draft: noDraft(),
    connections: new Set(),
    sentByCanvas: new Map(),
    written: new Map(),
    deltaReady: new Set(),
    flushing: false,
    ended: false,
    acts: made.actsFor !== undefined,
    builtFor: made.actsFor === undefined ? '' : whoOf(made),
    takenFor: made.actsFor === undefined ? '' : whoOf(made),
    builtAt: Date.now(),
    idleSince: Date.now(),
    reads,
    awakeSince: Date.now(),
    asleep: false,
    seeded: Promise.resolve(),
  };
  shellRef.live = live;

  seedCanvases(live, hooks.seeds?.({ principal: person, actions: ids, roles: made.roles, wire }), granted);
  follow(live, delta);

  if (emit !== undefined && buildClock !== undefined) {
    emit({ name: 'shell.build', startUnixNano: buildClock.startUnixNano, endUnixNano: buildClock.endUnixNano(), status: 'ok', attributes: { reset, hasPrincipal: principal !== null } });
  }

  return live;
};
