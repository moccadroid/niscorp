import type { ActionDefinition, ActionFragment, FunctionHandler, LayoutNode, RenderNode, Shell } from '@niscorp/nova';
import type { SeedEntry, SeedMutation } from '@niscorp/vex';
import type { LiveRead } from '../data';
import type { Emit } from '../runtime';
import type { DraftState } from './draft';
import type { ShellComposition, ShellConnection, ShellHostConfig, ShellOpening } from './types';

export type ShellLayouts = {
  layoutStore: Readonly<Record<string, LayoutNode>>;
  fragments: Readonly<Record<string, ActionFragment>>;
};

export const layoutsOf = (made: Pick<ShellComposition, 'layoutStore' | 'fragments'>): ShellLayouts => ({
  layoutStore: made.layoutStore ?? {},
  fragments: made.fragments ?? {},
});

// An action's layout is kept in the shell's layout store and named by ref:
// this is the definition as it was written, with the layout the store has now.
export const withLayoutInPlace = (definition: ActionDefinition, store: Shell['layoutStore']): ActionDefinition => {
  const layout = definition.layout;
  return layout === undefined || typeof layout === 'string' ? definition : { ...definition, layout: store.resolveReferences(layout) };
};

// `granted` is the map nova calls into, by reference: what a shell may call
// follows the roles an adopt answers, as its actions do.
export type ShellFunctions = {
  all: Readonly<Record<string, FunctionHandler>>;
  granted: Record<string, FunctionHandler>;
  descriptions: Readonly<Record<string, string>>;
};

export const keepGranted = (functions: ShellFunctions, granted: ShellComposition['grantedFunctions']): void => {
  const callable = granted(Object.keys(functions.all));
  for (const name of Object.keys(functions.granted)) if (!callable.has(name)) Reflect.deleteProperty(functions.granted, name);
  for (const name of callable) {
    const handler = functions.all[name];
    if (handler !== undefined) functions.granted[name] = handler;
  }
};

export type Live = {
  shell: Shell;
  sessionShell: Shell;
  actionIds: ReadonlySet<string>;
  entries: ReadonlyMap<string, SeedEntry | SeedMutation> | undefined;
  layouts: ShellLayouts;
  slottedCanvases: ReadonlySet<string>;
  functions: ShellFunctions;
  draft: DraftState;
  connections: Set<ShellConnection>;
  sentByCanvas: Map<string, string>;
  // What was last written out of each canvas, and the tree it was written from.
  written: Map<string, { tree: readonly RenderNode[]; message: string }>;
  sentFrame?: string;
  deltaReady: Set<ShellConnection>;
  flushing: boolean;
  ended: boolean;
  // Whose it is acts for a person: no screen is behind it, and it is left off the roster.
  acts: boolean;
  // The roles and the scope its functions are told, and those of the composition it last took (`whoOf`), where it acts.
  builtFor: string;
  takenFor: string;
  builtAt: number;
  idleSince: number | null;
  reads: Set<LiveRead>;
  // Since when nobody is connected and nothing woke it: for how long decides when it falls asleep (`sleep.ts`).
  awakeSince: number;
  asleep: boolean;
  waking?: Promise<void>;
  seeded: Promise<void>;
};

export const canvasesOf = (live: Live): string[] => Object.keys(live.shell.getState().canvases);

// Everything that addresses a shell does so through its cell, so a reset that replaces
// `live` reaches them all.
export type Cell = {
  live: Live;
  token: string | null;
  principal: string | null;
  opening?: ShellOpening;
  resetting?: Promise<void>;
  hasWaitingReset?: boolean;
  // How many of the host's changes its shell reflects.
  changes: number;
};

export type HostState = {
  config: ShellHostConfig;
  emit: Emit | undefined;
  kept: boolean;
  delta: boolean;
  durable: Map<string, Cell>;
  building: Map<string, Promise<Cell>>;
  living: Map<Live, Cell>;
  // How many times what is in force has changed since the host was made.
  changes: number;
  // Has one shell take its draft as it is to be, for whoever changes the draft to wait on.
  adoptDraft: (live: Live, next: DraftState) => Promise<void>;
};

// Disposing stays with the caller: the shell of a session that signs out
// nobody is disposed when its last terminal leaves.
export const whoOf = ({ roles, scope, installed }: { roles: readonly string[]; scope: Record<string, unknown>; installed?: readonly string[] | undefined }): string => 
  JSON.stringify([roles, scope, installed ?? null], (_key, value: unknown) => (typeof value === 'bigint' ? String(value) : value));

export const endShell = (host: HostState, live: Live): void => {
  live.ended = true;
  host.living.delete(live);
};
