import { z } from 'zod';
import { ago, scopeAt } from '@niscorp/vex';
import type { Ago } from '@niscorp/vex';
import { createIdentityCache, memoKey } from './cache';
import type { IdentityCache, IdentityRecord } from './cache';

// The `userId` of a caller nobody is signed in for. Every such caller shares it.
export const NOBODY_USER_ID = 'anonymous';

export type ResolvedIdentity = {
  roles: readonly string[];
  scope: Record<string, unknown>;
  installed: readonly string[] | undefined;
  memoKey: string;
  record?: IdentityRecord;
  // The person this principal acts for: whose `userId` it reads and writes under, with roles of its own.
  actsFor?: string;
};

// Whom a principal acts for, and which roles it has given the ones that person has now. No roles: it is nobody.
export type Acting = { person: string; roles: (person: readonly string[]) => readonly string[] };
export type ActingPrincipal = (principal: string) => Promise<Acting | undefined>;

export type IdentitySeam = {
  as?: string;
  resolve: (principal: string, read: (fingerprint: string, scope: Record<string, unknown>) => Promise<unknown>) => Promise<IdentityRecord>;
  /** The tables `resolve` reads other than through `read`: a change to one forgets every resolved identity. */
  tables?: readonly string[];
};

/**
 * `ago(span)` is "now minus `span` milliseconds", taken when the rows are read: a read whose filter keeps rows newer
 * than it is read again when its oldest row leaves the window, not at each minute.
 */
export type ScopeClock = { ago: (span: number) => Ago };

export type IdentityConfig = {
  seam?: IdentitySeam;
  assignments?: Readonly<Record<string, readonly string[]>>;
  scope?: (principal: string | null, identity: IdentityRecord | undefined, clock: ScopeClock) => Record<string, unknown>;
  readAs: (role: string, fingerprint: string, scope: Record<string, unknown>) => Promise<unknown>;
  max?: number;
  idleMs?: number;
  revalidateMs?: number;
};

export type Identity = {
  resolve: (principal: string | null, alreadyFound?: Acting) => Promise<ResolvedIdentity>;
  composeScope: (principal: string | null, resolved: ResolvedIdentity) => Record<string, unknown>;
  scopeValuesFor: (principal: string | null) => Promise<Record<string, unknown>>;
  invalidate: (principal: string) => boolean;
  invalidateTag: (tag: string) => readonly string[];
  invalidateAll: () => void;
  addActing: (prefix: string, acting: ActingPrincipal) => void;
  isActing: (principal: string) => boolean;
  roster?: Pick<IdentityCache, 'list' | 'meter'>;
  stop: () => void;
};

export const assignedRoles = (assignments: Readonly<Record<string, readonly string[]>> | undefined, principal: string | null): readonly string[] =>
  principal === null || assignments === undefined || !Object.hasOwn(assignments, principal) ? ['public'] : (assignments[principal] ?? ['public']);

// Loose on purpose: the record goes back to the app's own scope hook, which
// may read fields of its own on it.
const IdentityRecordSchema = z.looseObject({
  roles: z.array(z.string()),
  scope: z.record(z.string(), z.unknown()),
  installed: z.array(z.string()).optional(),
  tag: z.string().optional(),
});

// Names the field and what was expected there, never what the record said:
// that is somebody's roles and tenant.
const recordRefusal = (issues: readonly z.core.$ZodIssue[]): Error =>
  new Error(
    `moss: \`identity.resolve\` did not answer an identity record (${issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}). ` +
      'A record is { roles: string[], scope: {…}, installed?: string[], tag?: string }.',
  );

const resolveThrough =
  (seam: IdentitySeam, readAs: IdentityConfig['readAs']) =>
  async (principal: string): Promise<IdentityRecord> => {
    const role = seam.as;
    const read = async (fingerprint: string, scope: Record<string, unknown>): Promise<unknown> => {
      if (role === undefined) throw new Error('moss: identity.read needs identity.as — name the charter role the reader executes as');
      return readAs(role, fingerprint, scope);
    };
    const answered = IdentityRecordSchema.safeParse(await seam.resolve(principal, read));
    if (!answered.success) throw recordRefusal(answered.error.issues);
    return answered.data;
  };

export const createIdentity = (config: IdentityConfig): Identity => {
  const seam = config.seam;

  const cache =
    seam === undefined
      ? undefined
      : createIdentityCache({ resolve: resolveThrough(seam, config.readAs), max: config.max, idleMs: config.idleMs, revalidateMs: config.revalidateMs });

  const keys = new WeakMap<object, string>();
  const keyOf = (record: IdentityRecord): string => {
    const hit = keys.get(record);
    if (hit !== undefined) return hit;
    const key = memoKey(record.roles, record.installed);
    keys.set(record, key);
    return key;
  };

  const fromAssignments = (principal: string | null): ResolvedIdentity => {
    const roles = assignedRoles(config.assignments, principal);
    // The scope is empty on purpose: `composeScope` applies the scope hook.
    return { roles, scope: {}, installed: undefined, memoKey: memoKey(roles, undefined) };
  };

  const acting = new Map<string, ActingPrincipal>();
  const actingOf = (principal: string): ActingPrincipal | undefined => [...acting].find(([prefix]) => principal.startsWith(prefix))?.[1];

  // Never kept: it follows the person's own record, which is.
  const resolveActing = async (found: Acting | undefined): Promise<ResolvedIdentity> => {
    if (found === undefined) return fromAssignments(null);
    const person = await resolvePerson(found.person);
    const roles = found.roles(person.roles);
    if (roles.length === 0) return fromAssignments(null);
    const { installed, scope } = person;
    return { roles, scope, installed, memoKey: memoKey(roles, installed), record: { ...person.record, roles: [...roles], scope }, actsFor: found.person };
  };

  const resolvePerson = async (principal: string | null): Promise<ResolvedIdentity> => {
    if (cache !== undefined && principal !== null) {
      const record = await cache.get(principal);
      return { roles: record.roles, scope: record.scope, installed: record.installed, memoKey: keyOf(record), record };
    }
    return fromAssignments(principal);
  };

  const resolve = async (principal: string | null, alreadyFound?: Acting): Promise<ResolvedIdentity> => {
    if (alreadyFound !== undefined) return resolveActing(alreadyFound);
    const find = principal === null ? undefined : actingOf(principal);
    return principal === null || find === undefined ? resolvePerson(principal) : resolveActing(await find(principal));
  };

  // The scope hook is applied last and for each request, never kept with the
  // record: its values may follow the clock.
  const composeScope = (principal: string | null, resolved: ResolvedIdentity): Record<string, unknown> => {
    const person = resolved.actsFor ?? principal;
    return {
      userId: person ?? NOBODY_USER_ID,
      ...resolved.scope,
      ...(config.scope?.(person, resolved.record, { ago }) ?? {}),
    };
  };

  return {
    resolve,
    composeScope,
    scopeValuesFor: async (principal) => scopeAt(composeScope(principal, await resolve(principal)), Date.now()),
    invalidate: (principal) => cache?.invalidate(principal) ?? false,
    invalidateTag: (tag) => cache?.invalidateTag(tag) ?? [],
    invalidateAll: () => cache?.invalidateAll(),
    addActing: (prefix, find) => {
      acting.set(prefix, find);
    },
    isActing: (principal) => actingOf(principal) !== undefined,
    ...(cache !== undefined ? { roster: { list: cache.list, meter: cache.meter } } : {}),
    stop: () => cache?.stop(),
  };
};
