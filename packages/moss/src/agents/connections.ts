import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Acting, Replay } from '../feature';

export const KEY_PREFIX = 'ag_';
export const REFRESH_PREFIX = 'agr_';
export const PRINCIPAL_PREFIX = 'agent:';
export const INNER_PREFIX = 'agi_';
// Somebody undoing what an agent did, through the same editors with the same roles, whether or not it is still connected.
const OWN_PREFIX = `${PRINCIPAL_PREFIX}own:`;

const MINUTE = 60_000;
export const ACCESS_MS = 60 * MINUTE;
const REFRESH_MS = 90 * 24 * 60 * MINUTE;
const CHANGES_KEPT_MS = 180 * 24 * 60 * MINUTE;
const SWEPT_EVERY_MS = 60 * MINUTE;
const USED_EVERY_MS = 5 * MINUTE;
// Two processes of one client refresh at the same moment: the later is answered too. After that, a token used again was taken.
const REPLACED_GRACE_MS = MINUTE;

export type ConnectedAgent = { id: string; person: string; name: string; host: string; options: readonly string[]; connectedAt: string; lastUsedAt: string | null };

// Whoever uses the editors: `id` is null for the person themselves.
export type Agent = { id: string | null; person: string; name: string; options: readonly string[]; principal: string };
export type SignedIn = Agent & { id: string; lastUsedAt: string | null };

// The roles of an agent, given its person's and what they let it do besides.
export type RolesOf = (person: readonly string[], options: readonly string[]) => readonly string[];

export type Tokens = { access: string; refresh: string };

const moment = z.union([z.date(), z.string()]).transform((at) => new Date(at).toISOString());
const ConnectionRow = z.object({
  id: z.string(),
  person: z.string(),
  name: z.string(),
  client_id: z.string(),
  client_host: z.string(),
  options: z.array(z.string()),
  connected_at: moment,
  last_used_at: moment.nullable(),
});
const TokenRow = z.object({ connection: z.string(), kind: z.enum(['key', 'access', 'refresh']), expires_at: moment.nullable(), replaced_at: moment.nullable() });
const SignedInRow = ConnectionRow.extend(TokenRow.pick({ kind: true, expires_at: true }).shape);

export const rowsOf = (answered: unknown): unknown[] => (Array.isArray(answered) ? answered : answered === null || answered === undefined ? [] : [answered]);

export const hashOf = (secret: string): string => createHash('sha256').update(secret).digest('hex');
export const secretOf = (prefix: string): string => `${prefix}${randomBytes(32).toString('base64url')}`;

const inMs = (ms: number): string => new Date(Date.now() + ms).toISOString();
export const keptSince = (): string => inMs(-CHANGES_KEPT_MS);

const SHORTEST_KEY = KEY_PREFIX.length + 32;
const checkedKey = (key: string): string => {
  if (key.startsWith(KEY_PREFIX) && key.length >= SHORTEST_KEY) return key;
  throw new Error(`moss: a key of an agent begins with "${KEY_PREFIX}" and has at least ${String(SHORTEST_KEY)} characters. Leave \`key\` out and one is made.`);
};

export type Client = { id: string; name: string; host: string };

export type Connections = {
  connect: (asked: { person: string; name: string; key?: string; options?: readonly string[] }) => Promise<{ id: string; key: string }>;
  grant: (asked: { person: string; client: Client; options: readonly string[] }) => Promise<Tokens>;
  refresh: (token: string, clientId: string, mayStill: (person: string) => Promise<boolean>) => Promise<Tokens | undefined>;
  setOptions: (id: string, person: string, options: readonly string[]) => Promise<boolean>;
  revokeToken: (token: string) => Promise<void>;
  revoke: (id: string, person?: string) => Promise<boolean>;
  list: (person: string) => Promise<ConnectedAgent[]>;
  byKey: (key: string) => Promise<SignedIn | undefined>;
  byPrincipal: (principal: string) => Promise<Agent | undefined>;
  used: (agent: SignedIn) => Promise<void>;
  forget: (person: string) => Promise<void>;
  // At most once an hour, and never in the way of who asks.
  sweep: () => void;
};

const agentOf = ({ id, person, name, options, last_used_at: lastUsedAt }: z.infer<typeof ConnectionRow>): SignedIn => ({
  id,
  person,
  name,
  options,
  principal: `${PRINCIPAL_PREFIX}${id}`,
  lastUsedAt,
});
// The options are what a person lets an assistant: they themselves have all of them.
export const ownAgentOf = (person: string, options: readonly string[]): Agent => ({ id: null, person, name: '', options, principal: `${OWN_PREFIX}${person}` });

const hasRunOut = (expiresAt: string | null): boolean => expiresAt !== null && Date.parse(expiresAt) <= Date.now();

export const createConnections = (replay: Replay, options: readonly string[], ended: (principal: string) => void): Connections => {
  let sweptAt = 0;
  const connection = async (id: string): Promise<z.infer<typeof ConnectionRow> | undefined> => ConnectionRow.safeParse(rowsOf(await replay('agents/connection', { id }))[0]).data;
  const token = async (secret: string): Promise<z.infer<typeof TokenRow> | undefined> => {
    const row = TokenRow.safeParse(rowsOf(await replay('agents/token', { hash: hashOf(secret) }))[0]).data;
    return row === undefined || hasRunOut(row.expires_at) ? undefined : row;
  };
  const revoke: Connections['revoke'] = async (id, person) => {
    const found = await connection(id);
    if (found === undefined || (person !== undefined && found.person !== person)) return false;
    await replay('agents/revoke', { id, now: inMs(0) });
    ended(agentOf(found).principal);
    return true;
  };
  const pair = (): { tokens: Tokens; rows: { hash: string; kind: string; expires_at: string }[] } => {
    const tokens = { access: secretOf(KEY_PREFIX), refresh: secretOf(REFRESH_PREFIX) };
    return {
      tokens,
      rows: [
        { hash: hashOf(tokens.access), kind: 'access', expires_at: inMs(ACCESS_MS) },
        { hash: hashOf(tokens.refresh), kind: 'refresh', expires_at: inMs(REFRESH_MS) },
      ],
    };
  };

  return {
    connect: async ({ person, name, key: given, options: allowed = [] }) => {
      const key = given === undefined ? secretOf(KEY_PREFIX) : checkedKey(given);
      const id = randomUUID();
      await replay('agents/connect', { id, person, name, client_id: '', client_host: '', options: allowed, connected_at: inMs(0), tokens: [{ hash: hashOf(key), kind: 'key', expires_at: null }] });
      return { id, key };
    },
    grant: async ({ person, client, options: allowed }) => {
      const { tokens, rows } = pair();
      await replay('agents/connect', { id: randomUUID(), person, name: client.name, client_id: client.id, client_host: client.host, options: allowed, connected_at: inMs(0), tokens: rows });
      return tokens;
    },
    refresh: async (secret, clientId, mayStill) => {
      const kept = await token(secret);
      if (kept?.kind !== 'refresh') return undefined;
      const of = await connection(kept.connection);
      if (of === undefined || of.client_id !== clientId || !(await mayStill(of.person))) return undefined;
      const replaced = rowsOf(await replay('agents/token-replace', { hash: hashOf(secret), now: inMs(0) })).length > 0;
      if (!replaced && kept.replaced_at !== null && Date.now() - Date.parse(kept.replaced_at) > REPLACED_GRACE_MS) {
        console.error(`[moss:agents] a refresh token of the connection ${of.id} was used again long after it was replaced: the connection is ended.`);
        await revoke(of.id);
        return undefined;
      }
      const { tokens, rows } = pair();
      await replay('agents/tokens-add', { connection: of.id, tokens: rows });
      return tokens;
    },
    setOptions: async (id, person, allowed) => rowsOf(await replay('agents/options-set', { id, person, options: allowed })).length > 0,
    revokeToken: async (secret) => {
      const kept = await token(secret);
      if (kept !== undefined) await revoke(kept.connection);
    },
    revoke,
    list: async (person) =>
      z
        .array(ConnectionRow)
        .parse(rowsOf(await replay('agents/connections-of', { person })))
        .map(({ id, name, client_host: host, options: allowed, connected_at: connectedAt, last_used_at: lastUsedAt }) => ({ id, person, name, host, options: allowed, connectedAt, lastUsedAt })),
    byKey: async (key) => {
      const row = SignedInRow.safeParse(rowsOf(await replay('agents/signed-in', { hash: hashOf(key) }))[0]).data;
      return row === undefined || row.kind === 'refresh' || hasRunOut(row.expires_at) ? undefined : agentOf(row);
    },
    byPrincipal: async (principal) => {
      if (principal.startsWith(OWN_PREFIX)) return ownAgentOf(principal.slice(OWN_PREFIX.length), options);
      const id = z.uuid().safeParse(principal.slice(PRINCIPAL_PREFIX.length));
      const of = id.success ? await connection(id.data) : undefined;
      return of === undefined ? undefined : agentOf(of);
    },
    used: async ({ id, lastUsedAt }) => {
      const before = inMs(-USED_EVERY_MS);
      if (lastUsedAt === null || Date.parse(lastUsedAt) < Date.parse(before)) await replay('agents/used', { id, now: inMs(0), before });
    },
    forget: async (person) => {
      const theirs = z.array(ConnectionRow).parse(rowsOf(await replay('agents/connections-of', { person })));
      await replay('agents/forget', { person });
      for (const one of theirs) ended(agentOf(one).principal);
    },
    sweep: () => {
      if (Date.now() - sweptAt < SWEPT_EVERY_MS) return;
      sweptAt = Date.now();
      replay('agents/sweep', { now: inMs(0), kept_since: keptSince() }).catch((error: unknown) => {
        console.error('[moss:agents] what has run out could not be deleted, and is tried again in an hour:', error);
      });
    },
  };
};

// What an agent's shell asks the app's routes with. It never leaves the process, and ends with it.
export type InnerTokens = { of: (principal: string) => string; principalOf: (token: string) => string | undefined };

export const createInnerTokens = (): InnerTokens => {
  const secret = randomBytes(32).toString('hex');
  const start = `${INNER_PREFIX}${secret}.`;
  return {
    of: (principal) => `${start}${principal}`,
    principalOf: (token) => {
      const given = Buffer.from(token.slice(0, start.length));
      const known = Buffer.from(start);
      return given.length === known.length && timingSafeEqual(given, known) ? token.slice(start.length) : undefined;
    },
  };
};

export const actingOf = (agent: Agent, roles: RolesOf): Acting => ({ person: agent.person, roles: (person) => roles(person, agent.options) });
