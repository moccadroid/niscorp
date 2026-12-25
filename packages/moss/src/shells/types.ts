import type { ActionDefinition, ActionFragment, FetchFn, LayoutNode, RenderNode, Shell } from '@niscorp/nova';
import type { PhraseKeys } from '@niscorp/nova/i18n';
import type { QueryResponse, SeedEntry, SeedMutation } from '@niscorp/vex';
import type { ExistingQuery, Intent, LiveRead, QueryWriters } from '../data';
import type { ArtifactKind, DraftArtifact, NiscApp, SessionArtifacts, ShellCanvas, ShellManifest, Visitor } from '../manifest';
import type { Telemetry } from '../runtime';

export type ShellComposition = {
  // Where the principal acts for somebody: whom the app's code is told is asking.
  actsFor?: string;
  installed?: readonly string[] | undefined;
  roles: readonly string[];
  scope: Record<string, unknown>;
  actions: Readonly<Record<string, ActionDefinition>>;
  canvases: readonly ShellCanvas[];
  // The name of the shell's layout in the layout store. With none, nova's own is drawn.
  frame?: string;
  // The canvases the shell's layouts have a slot for, beside `canvases`.
  slottedCanvases?: readonly string[];
  // Of these names of the app's functions, the ones its principal's roles grant.
  grantedFunctions: (names: readonly string[]) => ReadonlySet<string>;
  layoutStore?: Readonly<Record<string, LayoutNode>>;
  fragments?: Readonly<Record<string, ActionFragment>>;
  entries?: ReadonlyMap<string, SeedEntry | SeedMutation>;
  components: Readonly<Record<string, ComponentContract>>;
};

export type ComponentContract = NonNullable<ShellManifest['components']>[string];

export type ShellHooks = {
  inputs?: ShellManifest['inputs'];
  seeds?: ShellManifest['seeds'];
  phrases?: NiscApp['phrases'];
  functions?: NiscApp['functions'];
  onSession?: NiscApp['onSession'];
  runs?: NiscApp['runs'];
  reconcilers?: NiscApp['reconcilers'];
};

export type ShellLimits = {
  // `0` or `Infinity` disables the sweep.
  idleMs?: number;
  delta?: boolean;
  // Also how long the build of a shell may take.
  endpointTimeoutMs?: number;
};

// What a shell asks of whoever checks what is added to its draft, and saves it.
export type DraftSaving = {
  add: (artifacts: unknown, drafted: readonly DraftArtifact[]) => Promise<{ drafted: readonly DraftArtifact[]; added: readonly { kind: ArtifactKind; id: string }[] }>;
  save: (drafted: readonly DraftArtifact[]) => Promise<{ save: string; artifacts: readonly { kind: ArtifactKind; id: string }[] }>;
};

export type ShellHostConfig = {
  // `drafted`: what is in the draft of the shell this is asked for.
  composition: (principal: string | null, drafted?: readonly DraftArtifact[]) => Promise<ShellComposition>;
  hooks: ShellHooks;
  phraseKeys?: PhraseKeys;
  kept?: boolean;
  // `reads`: where the live reads made over it are put, for as long as each is followed.
  wire: (token: string | null, reads?: Set<LiveRead>) => FetchFn;
  wrapWire?: (inner: FetchFn) => FetchFn;
  answerIntent?: (principal: string | null, writers: QueryWriters, asked: Intent | ExistingQuery) => Promise<QueryResponse>;
  artifacts?: (principal: string | null) => SessionArtifacts;
  draftSaving?: (principal: string | null) => DraftSaving;
  revokeSessions?: (principal: string) => Promise<void>;
  telemetry?: Telemetry;
  limits?: ShellLimits;
};

export type ShellConnection = {
  send: (text: string) => void;
  close: (code?: number, reason?: string) => void;
  seal?: (token: string) => Promise<string>;
};

export type ShellSession = {
  readonly shell: Shell;
  attach: (connection: ShellConnection, options?: { delta?: boolean }) => void;
  detach: (connection: ShellConnection) => void;
  resync: (connection: ShellConnection) => void;
  dispatch: (canvas: string, event: Record<string, unknown>) => void;
  publish: (channel: string, payload?: unknown) => void;
  back: () => boolean;
  popTo: (canvas: string, instance: string) => void;
  reset: () => void;
};

export type ShellReport = {
  principal: string;
  connections: number;
  since: number;
  idleSince: number | null;
  canvases: { id: string; actions: readonly string[] }[];
};

export type ShellSnapshot = {
  frame: RenderNode[];
  trees: Record<string, RenderNode[]>;
  seed?: string;
  settled: boolean;
  live: boolean;
  why: string[];
  drawnWith: string[];
  connect?: 'press';
};

export type ShellOpening = {
  seed?: string;
  inputs?: Record<string, Record<string, unknown>>;
  visitor?: Visitor | null;
  // How long the session waits for its screens to be whole before it is handed out.
  waitMs?: number;
};

export type ShellHost = {
  session: (token: string | null, principal: string | null, options?: ShellOpening) => Promise<ShellSession>;
  snapshot: (token: string | null, principal: string | null, options?: { waitMs?: number; inputs?: ShellOpening['inputs']; visitor?: ShellOpening['visitor'] }) => Promise<ShellSnapshot>;
  deliver: (principal: string, channel: string, payload?: unknown) => boolean;
  list: () => ShellReport[];
  reset: (principal: string) => boolean;
};

export type OwnedShellHost = {
  host: ShellHost;
  adopt: () => void;
  adoptFor: (principal: string) => void;
  // Ends the kept shell of a principal, at once: the next one is built anew. `unlessFor`: only where it was made for
  // other roles or another scope than these (`whoOf`). Answers whether it did.
  end: (principal: string, unlessFor?: string) => boolean;
  isFor: (principal: string, who: string) => boolean;
  stop: () => void;
};
