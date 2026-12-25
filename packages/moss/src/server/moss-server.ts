import type { Hono } from 'hono';
import type { VerifyReport } from '@niscorp/charter';
import type { ActionDefinition } from '@niscorp/nova';
import type { LiveRowsStats, QueryEngine, ScopePolicy, SeedEntry, SeedMutation } from '@niscorp/vex';
import type { MechanismReport } from '../liveness';
import type { ExecuteAs } from '../data';
import type { IdentityRecord, IdentityReport, ResolvedIdentity } from '../identity';
import type { Catalog } from '../artifactory';
import type { SessionArtifacts } from '../manifest';
import type { ShellHost } from '../shells';
import type { ReadVisitor, SocketAccept } from '../socket';

export type Env = { Variables: { principal: string | null; resolved: ResolvedIdentity } };

export type MossServer = Hono<Env> & {
  socket: SocketAccept;
  visitorOf?: ReadVisitor;
  shells?: ShellHost;
  principalOf: (token: string) => Promise<string | null>;
  page: (path: string) => { name: string; host: ShellHost; inputs: Record<string, Record<string, unknown>>; connect?: 'press' } | undefined;
  pages: readonly { name: string; path: string }[];
  // Whether the page at a path is one a feature of the app keeps out of other sites' frames.
  neverFramed?: (path: string) => boolean;
  // Builds nobody's shell once and drops it, and refuses as the boot does where the
  // functions it was given are wrong. The app calls it once it has the server and
  // before it listens: a session hook may reach for the server, and it is here that
  // one first runs.
  checkFunctions: () => Promise<void>;
  refresh: () => void;
  replaceActions: (source: string, actions: Record<string, ActionDefinition>) => void;
  replaceEntries: (source: string, entries: readonly (SeedEntry | SeedMutation)[]) => Promise<void>;
  actions: () => Readonly<Record<string, ActionDefinition>>;
  // What is published for everybody, with the calls a session's `artifacts` has.
  // `publisher`: who a publish is made by. No session reaches these rows: only
  // the app's own code on the server calls this, and its charter says who is granted
  // the action that does.
  defaults: (publisher: string) => SessionArtifacts;
  catalogOf: (principal: string | null) => Promise<Catalog>;
  policyForRoles: (roles: readonly string[]) => ScopePolicy;
  charterReport: () => VerifyReport;
  invalidateIdentity: (principal: string) => boolean;
  identity: (principal: string | null) => Promise<IdentityRecord>;
  executeAs: ExecuteAs;
  executeAsOrThrow: ExecuteAs;
  invalidateTag: (tag: string) => number;
  nudge: (principal: string, channel: string) => void;
  /** Settles once every timer is stopped and the connection the database is listened to on is closed: end the pool after it. */
  close: () => Promise<void>;
  /** What the database tells this process each commit wrote, whoever wrote it: hand it to tide's driver as `changes`. */
  changes: QueryEngine['changes'];
  /**
   * What keeps this process's screens and sessions current without a timer: whether the database is heard, what
   * followed reads cost and spared, and each mechanism the database's word replaced a timer for.
   */
  liveness: () => {
    heard: boolean | undefined;
    rows: LiveRowsStats;
    sessions?: MechanismReport;
    pointer?: MechanismReport;
    identity: MechanismReport;
  };
  identities?: { list: () => IdentityReport[]; meter: () => { size: number; max: number; resolved: number; evicted: number; expired: number } };
};
