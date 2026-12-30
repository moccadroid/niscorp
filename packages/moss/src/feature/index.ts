import type { Hono } from 'hono';
import type { Charter } from '@niscorp/charter';
import type { ActionDefinition, FetchFn, Shell } from '@niscorp/nova';
import type { Sequence, Upgrader } from '@niscorp/strata';
import type { DocumentStore } from '@niscorp/strata/postgres';
import type { SeedEntry, SeedMutation, WriteEvent } from '@niscorp/vex';
import type { Telemetry } from '../runtime';

export type FeatureEnv = { Variables: { principal: string | null } };

// `installed` undefined: the app keeps no list, and every integration is live.
// `actsFor`: the person it acts for, where it does.
export type PrincipalIdentity = { roles: readonly string[]; installed: readonly string[] | undefined; actsFor?: string };

export type CredentialAnswer = { principal: string; acting?: Acting } | { refused: { status: 401 | 403; error: string; message: string; headers?: Record<string, string> } };

type Actions = Readonly<Record<string, ActionDefinition>>;

export type Replay = (fingerprint: string, context: Record<string, unknown>) => Promise<unknown>;

// Whom a principal acts for, and which roles it has given the ones that person has now. No roles: it is nobody.
export type Acting = { person: string; roles: (person: readonly string[]) => readonly string[] };

// The shell of a principal that acts for a person, kept as a person's is. It stays awake until `leave`. `idle` answers
// false where something it runs is not done in that time. `renewed`: what the principal may do changed since it was
// last opened, and the shell is a new one.
export type OpenShell = {
  shell: Shell;
  renewed: boolean;
  // Whether what the principal may do is still what this shell was made for. False too where it is nobody any more.
  stands: () => Promise<boolean>;
  // How long the app lets a call take, where it says so.
  callsLastMs: number | undefined;
  idle: (waitMs: number) => Promise<boolean>;
  dispatch: (canvas: string, event: Record<string, unknown>) => void;
  leave: () => void;
};

export type FeatureSeams = {
  mountRoutes: (routes: Hono<FeatureEnv>) => void;
  mountOperatorRoutes: (routes: Hono<FeatureEnv>) => void;
  registerCredential: (prefix: string, principalOf: (token: string, request: Request) => Promise<CredentialAnswer>) => void;

  addActing: (prefix: string, acting: (principal: string) => Promise<Acting | undefined>) => void;
  // Undefined: the principal acts for nobody, or no longer.
  openShell: (token: string, principal: string) => Promise<OpenShell | undefined>;
  endShell: (principal: string) => void;
  wireOf: (token: string) => FetchFn;

  resolveIdentity: (principal: string | null) => Promise<PrincipalIdentity>;
  scopeOf: (principal: string) => Promise<Record<string, unknown>>;

  grantedActionIds: (roles: readonly string[], installed: readonly string[] | undefined) => readonly string[];
  actions: () => Actions;
  replaceActions: (actions: Record<string, ActionDefinition>) => void;
  refusalOf: (actions: Actions) => string | undefined;
  setActionsLoader: (load: () => Promise<Record<string, ActionDefinition>>) => void;
  addCatalogFilter: (filter: (ids: readonly string[], installed: ReadonlySet<string> | undefined) => readonly string[]) => void;
  charter: Charter;
  components: Readonly<Record<string, { meta?: { description?: string; propsSchema?: unknown } }>>;
  layoutMisfits: (layout: unknown) => string[];
  endlessChains: (actions: Actions) => { path: string; through: readonly string[] }[];

  ownEntries: (entries: readonly (SeedEntry | SeedMutation)[]) => Promise<Replay>;
  grammars: Upgrader;
  upgradeStore: (store: DocumentStore) => Promise<void>;
  fingerprints: () => Promise<readonly string[]>;
  fingerprintsFor: (principal: string | null) => Promise<readonly string[]>;
  onWrite: (listener: (event: WriteEvent, request: { header: (name: string) => string | undefined }) => void) => () => void;

  telemetry: Telemetry | undefined;

  // The page of the app's (`pages`) that answers at this path is never drawn inside another site's, whatever else it is
  // asked with. Answers whether there is one.
  neverFramed: (path: string) => boolean;
  wrapWire: (wrap: (inner: FetchFn) => FetchFn) => void;
};

export type Feature = {
  name: string;
  tables?: {
    names: readonly string[];
    sequences?: readonly Sequence[];
  };
  start: (seams: FeatureSeams) => void | Promise<void>;
};
