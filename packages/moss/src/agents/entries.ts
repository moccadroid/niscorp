import type { Filter, SeedEntry, SeedMutation } from '@niscorp/vex';

const context = (columns: readonly string[]): Record<string, { $context: string }> => Object.fromEntries(columns.map((column) => [column, { $context: column }]));
const is = (field: string, key: string): Filter => ({ eq: [field, { $context: key }] });

const CONNECTION = ['id', 'person', 'name', 'client_id', 'client_host', 'options', 'connected_at', 'last_used_at', 'revoked_at'].map((column) => `agent_connections.${column}`);
const CHANGE = ['id', 'agent', 'editor', 'title', 'thing', 'pressed', 'input', 'fields', 'made', 'undoes', 'undone_by', 'at'].map((column) => `agent_changes.${column}`);
const LIVE: Filter = { isNull: 'agent_connections.revoked_at' };

const reads: readonly SeedEntry[] = [
  {
    fingerprint: 'agents/connection',
    intent: 'A connection that stands',
    dsl: { from: ['agent_connections'], fields: CONNECTION, filter: { and: [is('agent_connections.id', 'id'), LIVE] }, limit: 1 },
  },
  {
    fingerprint: 'agents/connections-of',
    intent: 'The connections of a person that stand, the newest first',
    dsl: {
      from: ['agent_connections'],
      fields: CONNECTION,
      filter: { and: [is('agent_connections.person', 'person'), LIVE] },
      sort: [{ field: 'agent_connections.connected_at', dir: 'desc' }],
      limit: 200,
    },
  },
  {
    fingerprint: 'agents/token',
    intent: 'What a token is kept as',
    dsl: {
      from: ['agent_tokens'],
      fields: ['agent_tokens.connection', 'agent_tokens.kind', 'agent_tokens.expires_at', 'agent_tokens.replaced_at'],
      filter: is('agent_tokens.hash', 'hash'),
      limit: 1,
    },
  },
  {
    fingerprint: 'agents/changes-of',
    intent: 'What the agents of a person changed, the newest first',
    dsl: { from: ['agent_changes'], fields: CHANGE, filter: is('agent_changes.person', 'person'), sort: [{ field: 'agent_changes.at', dir: 'desc' }], limit: 100 },
  },
  {
    fingerprint: 'agents/change',
    intent: 'One change of a person’s agents',
    dsl: { from: ['agent_changes'], fields: CHANGE, filter: { and: [is('agent_changes.id', 'id'), is('agent_changes.person', 'person')] }, limit: 1 },
  },
];

const writes: readonly SeedMutation[] = [
  {
    fingerprint: 'agents/connect',
    intent: 'Keep a connection, with the hashes of what it signs in with',
    mutation: [
      { op: 'insert', table: 'agent_connections', values: context(['id', 'person', 'name', 'client_id', 'client_host', 'options', 'connected_at']) },
      {
        op: 'insertEach',
        table: 'agent_tokens',
        items: { $context: 'tokens' },
        values: { hash: { $item: 'hash' }, connection: { $context: 'id' }, kind: { $item: 'kind' }, expires_at: { $item: 'expires_at' } },
      },
    ],
  },
  {
    fingerprint: 'agents/tokens-add',
    intent: 'Keep the hashes of new tokens of a connection',
    mutation: {
      op: 'insertEach',
      table: 'agent_tokens',
      items: { $context: 'tokens' },
      values: { hash: { $item: 'hash' }, connection: { $context: 'connection' }, kind: { $item: 'kind' }, expires_at: { $item: 'expires_at' } },
    },
  },
  {
    fingerprint: 'agents/token-replace',
    intent: 'Mark a refresh token as replaced, where it was not yet',
    mutation: { op: 'update', table: 'agent_tokens', set: { replaced_at: { $context: 'now' } }, where: { and: [is('agent_tokens.hash', 'hash'), { isNull: 'agent_tokens.replaced_at' }] } },
  },
  {
    fingerprint: 'agents/used',
    intent: 'Keep when a connection was last used, where that was a while ago',
    mutation: {
      op: 'update',
      table: 'agent_connections',
      set: { last_used_at: { $context: 'now' } },
      where: { and: [is('agent_connections.id', 'id'), { or: [{ isNull: 'agent_connections.last_used_at' }, { lt: ['agent_connections.last_used_at', { $context: 'before' }] }] }] },
    },
  },
  {
    fingerprint: 'agents/options-set',
    intent: 'Change what a person lets a connection of theirs do besides',
    mutation: {
      op: 'update',
      table: 'agent_connections',
      set: { options: { $context: 'options' } },
      where: { and: [is('agent_connections.id', 'id'), is('agent_connections.person', 'person'), LIVE] },
    },
  },
  {
    fingerprint: 'agents/revoke',
    intent: 'End a connection, and forget what it signs in with',
    mutation: [
      { op: 'update', table: 'agent_connections', set: { revoked_at: { $context: 'now' } }, where: { and: [is('agent_connections.id', 'id'), LIVE] } },
      { op: 'delete', table: 'agent_tokens', where: is('agent_tokens.connection', 'id') },
    ],
  },
  {
    fingerprint: 'agents/code-add',
    intent: 'Keep the hash of a code a person allowed',
    mutation: { op: 'insert', table: 'agent_codes', values: context(['hash', 'person', 'name', 'client_id', 'client_host', 'options', 'redirect_uri', 'challenge', 'expires_at']) },
  },
  { fingerprint: 'agents/code-take', intent: 'Take a code: it is used once', mutation: { op: 'delete', table: 'agent_codes', where: is('agent_codes.hash', 'hash') } },
  {
    fingerprint: 'agents/change-add',
    intent: 'Keep what an agent changed',
    mutation: { op: 'insert', table: 'agent_changes', values: context(['id', 'connection', 'person', 'agent', 'editor', 'title', 'thing', 'pressed', 'input', 'fields', 'made', 'undoes', 'at']) },
  },
  {
    fingerprint: 'agents/change-undone',
    intent: 'Mark a change as undone, where it was not yet',
    mutation: { op: 'update', table: 'agent_changes', set: { undone_by: { $context: 'by' } }, where: { and: [is('agent_changes.id', 'id'), { isNull: 'agent_changes.undone_by' }] } },
  },
  {
    fingerprint: 'agents/sweep',
    intent: 'Delete the codes and tokens that have run out, and the changes older than they are kept',
    mutation: [
      { op: 'delete', table: 'agent_codes', where: { lt: ['agent_codes.expires_at', { $context: 'now' }] } },
      { op: 'delete', table: 'agent_tokens', where: { lt: ['agent_tokens.expires_at', { $context: 'now' }] } },
      { op: 'delete', table: 'agent_changes', where: { lt: ['agent_changes.at', { $context: 'changes_before' }] } },
    ],
  },
  {
    fingerprint: 'agents/forget',
    intent: 'Delete everything of a person’s agents',
    mutation: [
      { op: 'delete', table: 'agent_changes', where: is('agent_changes.person', 'person') },
      { op: 'delete', table: 'agent_codes', where: is('agent_codes.person', 'person') },
      { op: 'delete', table: 'agent_connections', where: is('agent_connections.person', 'person') },
    ],
  },
];

export const AGENT_ENTRIES: readonly (SeedEntry | SeedMutation)[] = [...reads, ...writes];
