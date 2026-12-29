import { randomBytes } from 'node:crypto';
import { snapshotShell } from '@niscorp/nova/reflect';
import { emitterOf } from '../runtime';
import { buildShell } from './build';
import type { BuildRequest } from './build';
import { SHELL_GONE, draftedIn } from './draft';
import type { DraftState } from './draft';
import type { OwnedShellHost, ShellComposition, ShellHost, ShellHostConfig, ShellReport } from './types';
import { endShell, keepGranted, layoutsOf, whoOf } from './host-state';
import type { Cell, HostState, Live } from './host-state';
import { sessionOn } from './sessions';
import { sleepIfLeft, wake } from './sleep';
import { DEFAULT_SNAPSHOT_WAIT_MS, needOf, read, settle } from './snapshot';
import { attach } from './stream';

export const DEFAULT_IDLE_MS = 30 * 60 * 1000;

const SWEEP_EVERY_MS = 60 * 1000;

const DEFAULT_BUILD_TIMEOUT_MS = 30_000;

const sweep = (host: HostState, idleMs: number): void => {
  const { durable } = host;
  const now = Date.now();
  for (const [principal, cell] of [...durable]) {
    const live = cell.live;
    if (live.ended) {
      durable.delete(principal);
      continue;
    }
    sleepIfLeft(live, now);
    if (live.connections.size > 0 || live.idleSince === null) continue;
    if (!(idleMs > 0 && now - live.idleSince >= idleMs)) continue;
    endShell(host, live);
    live.shell.dispose();
    durable.delete(principal);
  }
};

const isMadeFor = ({ builtFor, takenFor }: Live, who: string): boolean => builtFor === who && takenFor === who;

const endKept = (host: HostState, principal: string, unlessFor: string | undefined): boolean => {
  const cell = host.durable.get(principal);
  if (cell === undefined || (unlessFor !== undefined && !cell.live.ended && isMadeFor(cell.live, unlessFor))) return false;
  host.durable.delete(principal);
  if (cell.live.ended) return false;
  endShell(host, cell.live);
  cell.live.shell.dispose();
  return true;
};

const rosterOf = (durable: ReadonlyMap<string, Cell>): ShellReport[] => {
  const reports: ShellReport[] = [];
  for (const [principal, cell] of durable) {
    const live = cell.live;
    if (live.ended || live.acts) continue;
    try {
      const canvases = snapshotShell(live.shell)
        .canvases.filter((canvas) => canvas.items.length > 0)
        .map((canvas) => ({ id: canvas.id, actions: canvas.items.map((item) => item.definitionId) }));
      reports.push({ principal, connections: live.connections.size, since: live.builtAt, idleSince: live.idleSince, canvases });
    } catch (error) {
      console.error(`[moss/shells] the shell of ${principal} could not be read for the roster, and is left off it:`, error);
    }
  }
  return reports;
};

const sameDocument = (one: unknown, other: unknown): boolean => one === other || JSON.stringify(one) === JSON.stringify(other);

// Only what is answered differently than last time is set: a shell's own code
// changes these while it runs (`shell.setLayout`), and an adopt must not undo
// that. A ref or a fragment that is answered no longer is taken out.
const takeLayouts = (live: Live, made: ShellComposition): void => {
  const taken = live.layouts;
  const answered = layoutsOf(made);
  for (const [ref, layout] of Object.entries(answered.layoutStore)) {
    if (!sameDocument(taken.layoutStore[ref], layout)) live.shell.setLayout(ref, layout);
  }
  for (const ref of Object.keys(taken.layoutStore)) {
    if (!Object.hasOwn(answered.layoutStore, ref)) live.shell.layoutStore.delete(ref);
  }
  for (const [id, fragment] of Object.entries(answered.fragments)) {
    if (!sameDocument(taken.fragments[id], fragment)) live.shell.registerAction({ ...fragment, id });
  }
  for (const id of Object.keys(taken.fragments)) {
    if (!Object.hasOwn(answered.fragments, id)) live.shell.removeAction(id);
  }
  live.layouts = answered;
};

// Nova gives a shell a canvas when something is first pushed onto it, and
// keeps it out of the canvases a frame loops over. One that a layout had a
// slot for, and none has now, is taken out with what is mounted on it.
const takeCanvases = (live: Live, made: ShellComposition): void => {
  const slotted = new Set(made.slottedCanvases);
  for (const id of live.slottedCanvases) if (!slotted.has(id)) live.shell.removeCanvas(id);
  live.slottedCanvases = slotted;
};

const takeComposition = (live: Live, made: ShellComposition): void => {
  for (const [name, contract] of Object.entries(made.components)) {
    if (!live.shell.registry.has(name)) live.shell.registry.register(name, contract);
  }
  for (const id of live.actionIds) if (!Object.hasOwn(made.actions, id)) live.shell.removeAction(id);
  for (const definition of Object.values(made.actions)) live.shell.registerAction(definition);
  live.actionIds = new Set(Object.keys(made.actions));
  live.entries = made.entries;
  if (live.acts) live.takenFor = whoOf(made);
  takeLayouts(live, made);
  takeCanvases(live, made);
  keepGranted(live.functions, made.grantedFunctions);
};

// For the one shell whose draft is to change, and awaited by whoever changes
// it. The draft is as it is to be only once the shell has taken it: one the
// shell could not take leaves both as they were.
const adoptDraft = async (host: HostState, live: Live, next: DraftState): Promise<void> => {
  for (;;) {
    const cell = host.living.get(live);
    if (cell === undefined || cell.live !== live) throw new Error(SHELL_GONE);
    // Read before the await, as an adopt reads it.
    const changes = host.changes;
    const made = await host.config.composition(cell.principal, draftedIn(next));
    if (live.ended || cell.live !== live) throw new Error(SHELL_GONE);
    // The shell adopted an answer that was asked for after this one: this one is the older, and is asked for again.
    if (changes < cell.changes) continue;
    cell.changes = changes;
    live.draft = next;
    takeComposition(live, made);
    return;
  }
};

const adopt = (host: HostState, cell: Cell): void => {
  const adopting = async (): Promise<void> => {
    const asked = cell.live;
    if (asked.ended) return;
    const drafted = asked.draft;
    // Read before the await, so the answer reflects at least this many changes.
    const changes = host.changes;
    const made = await host.config.composition(cell.principal, draftedIn(drafted));
    // The answer carries the draft of the shell it was asked for, and is that
    // shell's alone. Where a reset replaced it meanwhile the answer is dropped:
    // the new shell has no draft, and adopts for itself where it is behind
    // (`registerLiving`).
    // Two changes are answered by app code in either order. An answer for a
    // change the shell already reflects is the older one, and is dropped.
    if (asked.ended || changes <= cell.changes) return;
    // The draft moved while this was asked for: it is asked for again, with the draft as it is.
    if (asked.draft !== drafted) {
      adopt(host, cell);
      return;
    }
    cell.changes = changes;
    takeComposition(asked, made);
  };
  adopting().catch((error: unknown) => {
    console.error(`[moss/shells] the shell of ${cell.principal ?? 'nobody'} could not adopt what changed, and keeps what it held:`, error);
  });
};

// A shell whose build is under way is not walked: it lands reflecting fewer
// changes than there have been, and adopts then (`registerLiving`).
const adoptAll = (host: HostState): void => {
  host.changes += 1;
  for (const cell of [...host.living.values()]) adopt(host, cell);
};

// Counted as a change of the host's, so the answer is not dropped as one the
// shell already reflects. The shells of everybody else adopt at the next change.
const adoptFor = (host: HostState, principal: string): void => {
  host.changes += 1;
  for (const cell of shellsOf(host, principal)) adopt(host, cell);
};

type Built = { live: Live; changes: number };

const COUNTED_AT_ONCE_MS = 1000;

// The time the process itself computes counts as one step at most, however long it lasts: a start on
// a busy machine, or beside other shells' builds, is slow, and what hangs leaves the process idle.
const afterWaiting = (limitMs: number, past: () => void): (() => void) => {
  let left = limitMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = (): void => {
    const step = Math.min(left, COUNTED_AT_ONCE_MS);
    timer = setTimeout(() => {
      left -= step;
      if (left > 0) wait();
      else past();
    }, step);
    timer.unref?.();
  };
  wait();
  return () => clearTimeout(timer);
};

const buildLimitOf = (host: HostState): number => host.config.limits?.endpointTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;

// Bounded, because a build runs app code, which can hang: past the limit
// whoever waited is refused. `undefined`: it stopped because nobody wanted it
// any more (`wanted`), and nobody is refused.
const build = (host: HostState, asked: Omit<BuildRequest, 'wanted'>, wanted: () => boolean = () => true): Promise<Built | undefined> => {
  // Read before the build asks anything, so its shell reflects at least these.
  const changes = host.changes;
  const limit = buildLimitOf(host);
  return new Promise((resolve, reject) => {
    let inTime = true;
    const stop = afterWaiting(limit, () => {
      inTime = false;
      reject(new Error(`moss: the shell of ${asked.principal ?? 'nobody'} was not built within ${limit}ms.`));
    });
    buildShell(host, { ...asked, wanted: () => inTime && wanted() })
      .then((live) => resolve(live === undefined ? undefined : { live, changes }), reject)
      .finally(stop);
  });
};

const builtOrThrow = (built: Built | undefined): Built => {
  if (built === undefined) throw new Error('moss: a build stopped without a shell, and without having run out of time.');
  return built;
};

// A shell that ended while it was built (app code signed out) is not added:
// nothing would take it out of `living` again.
const registerLiving = (host: HostState, cell: Cell): void => {
  if (cell.live.ended) return;
  host.living.set(cell.live, cell);
  if (cell.changes < host.changes) adopt(host, cell);
};

const open = async (host: HostState, asked: Omit<BuildRequest, 'reset' | 'wanted'>, keep: boolean): Promise<Cell> => {
  const { live, changes } = builtOrThrow(await build(host, { ...asked, reset: false }));
  const cell: Cell = { live, token: asked.token, principal: asked.principal, ...(asked.opening !== undefined ? { opening: asked.opening } : {}), changes };
  if (keep && asked.principal !== null) host.durable.set(asked.principal, cell);
  registerLiving(host, cell);
  return cell;
};

// For whoever arrives. A shell whose reads are not answered is replaced, not
// shown as it was; where none can be built either, whoever arrives is refused
// and it sleeps on, with what was typed in it, for the next.
const awake = async (host: HostState, cell: Cell, principal: string): Promise<Cell> => {
  // Until a reset is done, the one that stands is the one it replaces.
  if (cell.live.asleep) await cell.resetting;
  const { live } = cell;
  if (!live.asleep && !live.ended) return cell;
  try {
    await wake(live, buildLimitOf(host));
  } catch (error) {
    console.error(`[moss/shells] the shell of ${principal} could not be woken, and is built again:`, error);
    if (cell.live === live) resetCell(host, cell);
    await cell.resetting;
    if (cell.live === live && !live.ended) throw new Error('moss: what is on the screens could not be read again.');
  }
  if (!cell.live.ended) return cell;
  // It ended meanwhile: they signed out, or were away for too long.
  if (host.durable.get(principal) === cell) host.durable.delete(principal);
  return keptCell(host, cell.token, principal);
};

// A build awaits, so two arrivals at once (a page's read and its socket) would
// each build a shell: a build under way is shared through `building`.
const keptCell = (host: HostState, token: string | null, principal: string): Promise<Cell> => {
  const { durable, building } = host;
  // A rebuild authorizes as the newest session.
  const newest = (cell: Cell): Cell => {
    cell.token = token;
    return cell;
  };
  const existing = durable.get(principal);
  if (existing !== undefined) return awake(host, newest(existing), principal);
  const arriving = building.get(principal);
  if (arriving !== undefined) return arriving.then(newest);
  const started = open(host, { token, principal }, true).finally(() => building.delete(principal));
  building.set(principal, started);
  return started;
};

const replaceShell = async (host: HostState, cell: Cell): Promise<void> => {
  const stands = (): boolean => !cell.live.ended;
  if (!stands()) return;
  // Built before the old shell is disposed: the build runs app code, and a
  // throw after the disposal would leave the session with nothing.
  const built = await build(host, { token: cell.token, principal: cell.principal, ...(cell.opening !== undefined ? { opening: cell.opening } : {}), reset: true }, stands);
  if (built === undefined) return;
  const old = cell.live;
  if (!stands()) {
    endShell(host, built.live);
    built.live.shell.dispose();
    return;
  }
  const carried = [...old.connections].map((connection) => ({ connection, wants: old.deltaReady.has(connection) }));
  endShell(host, old);
  old.connections.clear();
  old.shell.dispose();
  cell.live = built.live;
  cell.changes = built.changes;
  registerLiving(host, cell);
  for (const { connection, wants } of carried) attach(built.live, connection, host.delta && wants);
};

// Resets of a cell run in turn. One that arrives while another waits for its
// turn is answered by that one, whose build has read nothing yet. It is never
// answered by the build under way: that may have read past the change it is for.
const resetCell = (host: HostState, cell: Cell): void => {
  if (cell.hasWaitingReset === true) return;
  cell.hasWaitingReset = true;
  const turn = (cell.resetting ?? Promise.resolve()).then(() => {
    cell.hasWaitingReset = false;
    return replaceShell(host, cell);
  });
  cell.resetting = turn.catch((error: unknown) => console.error('[moss/shells] a reset failed to rebuild', error));
};

const shellsOf = (host: HostState, principal: string): Cell[] => {
  if (!host.kept) return [...host.living.values()].filter((cell) => cell.principal === principal);
  const cell = host.durable.get(principal);
  return cell === undefined || cell.live.ended ? [] : [cell];
};

const startSweep = (host: HostState): (() => void) => {
  const idleMs = host.config.limits?.idleMs ?? DEFAULT_IDLE_MS;
  const sweeper = setInterval(() => sweep(host, idleMs), idleMs > 0 ? Math.min(idleMs, SWEEP_EVERY_MS) : SWEEP_EVERY_MS);
  sweeper.unref?.();
  return () => clearInterval(sweeper);
};

const snapshotOf =
  (host: HostState): ShellHost['snapshot'] =>
  async (token, principal, options) => {
    const { kept } = host;
    const waitMs = options?.waitMs ?? DEFAULT_SNAPSHOT_WAIT_MS;
    if (principal !== null && kept) {
      const cell = await keptCell(host, token, principal);
      const settled = await settle(cell.live, waitMs);
      return { ...read(cell.live), settled, ...needOf(cell.live, principal, kept) };
    }
    const seed = randomBytes(9).toString('hex');
    const opening = { seed, ...(options?.inputs !== undefined ? { inputs: options.inputs } : {}), ...(options?.visitor !== undefined ? { visitor: options.visitor } : {}) };
    const { live } = builtOrThrow(await build(host, { token, principal, opening, reset: false }));
    try {
      const settled = await settle(live, waitMs);
      return { ...read(live), seed, settled, ...needOf(live, principal, kept) };
    } finally {
      endShell(host, live);
      live.shell.dispose();
    }
  };

const deliverTo =
  (host: HostState): ShellHost['deliver'] =>
  (principal, channel, payload) => {
    const publish = (cell: Cell): boolean => {
      try {
        cell.live.shell.publish(channel, payload);
        return true;
      } catch (error) {
        console.error(`[moss/shells] a delivery on "${channel}" to the shell of ${principal} failed:`, error);
        return false;
      }
    };
    const took = shellsOf(host, principal).map((cell) => {
      if (!cell.live.asleep) return publish(cell);
      // What it does with the message can read what is on its screens.
      const told = (): void => void publish(cell);
      wake(cell.live, buildLimitOf(host)).then(told, told);
      return true;
    });
    return took.includes(true);
  };

export const createShellHost = (config: ShellHostConfig): OwnedShellHost => {
  const host: HostState = {
    config,
    emit: emitterOf(config.telemetry),
    kept: config.kept ?? true,
    delta: config.limits?.delta ?? false,
    durable: new Map(),
    building: new Map(),
    living: new Map(),
    changes: 0,
    adoptDraft: (live, next) => adoptDraft(host, live, next),
  };
  const reset = (cell: Cell): void => resetCell(host, cell);

  const handedOut: ShellHost = {
    session: async (token, principal, options) => {
      if (principal === null || !host.kept) {
        const cell = await open(host, { token, principal, ...(options !== undefined ? { opening: options } : {}) }, false);
        if (options?.waitMs !== undefined) await settle(cell.live, options.waitMs);
        return sessionOn(host, cell, true, reset);
      }
      return sessionOn(host, await keptCell(host, token, principal), false, reset);
    },
    snapshot: snapshotOf(host),
    deliver: deliverTo(host),
    list: () => rosterOf(host.durable),
    reset: (principal) => {
      const theirs = shellsOf(host, principal);
      for (const cell of theirs) reset(cell);
      return theirs.length > 0;
    },
  };
  const isFor: OwnedShellHost['isFor'] = (principal, who) => {
    const cell = host.durable.get(principal);
    return cell !== undefined && !cell.live.ended && isMadeFor(cell.live, who);
  };
  return {
    host: handedOut,
    adopt: () => adoptAll(host),
    adoptFor: (principal) => adoptFor(host, principal),
    end: (principal, unlessFor) => endKept(host, principal, unlessFor),
    isFor,
    stop: startSweep(host),
  };
};
