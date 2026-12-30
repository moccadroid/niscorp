import type { Filter, SeedEntry, SeedMutation } from '@niscorp/vex';

const context = (columns: readonly string[]): Record<string, { $context: string }> => Object.fromEntries(columns.map((column) => [column, { $context: column }]));
const is = (field: string, key: string): Filter => ({ eq: [field, { $context: key }] });

const CONNECTION = ['id', 'person', 'name', 'client_id', 'client_host', 'options', 'connected_at', 'last_used_at', 'revoked_at'].map((column) => `moss_agent_connections.${column}`);
const RECORDED = ['id', 'connection', 'agent', 'editor', 'title', 'thing', 'pressed', 'pressed_on', 'input', 'fields', 'is_new', 'made', 'undoes', 'at'];
const CHANGE = [...RECORDED, 'undone_by'].map((column) => `moss_agent_changes.${column}`);
const LIVE: Filter = { isNull: 'moss_agent_connections.revoked_at' };

const reads: readonly SeedEntry[] = [
  {
    fingerprint: 'agents/connection',
    intent: 'A connection that stands',
    dsl: { from: ['moss_agent_connections'], fields: CONNECTION, filter: { and: [is('moss_agent_connections.id', 'id'), LIVE] }, limit: 1 },
  },
  {
    fingerprint: 'agents/signed-in',
    intent: 'What a token is kept as, with its connection where that stands',
    dsl: {
      from: ['moss_agent_tokens', 'moss_agent_connections'],
      fields: ['moss_agent_tokens.kind', 'moss_agent_tokens.expires_at', ...CONNECTION],
      filter: { and: [is('moss_agent_tokens.hash', 'hash'), LIVE] },
      limit: 1,
    },
  },
  {
    fingerprint: 'agents/connections-of',
    intent: 'The connections of a person that stand, the newest first',
    dsl: {
      from: ['moss_agent_connections'],
      fields: CONNECTION,
      filter: { and: [is('moss_agent_connections.person', 'person'), LIVE] },
      sort: [{ field: 'moss_agent_connections.connected_at', dir: 'desc' }],
      limit: 200,
    },
  },
  {
    fingerprint: 'agents/token',
    intent: 'What a token is kept as',
    dsl: {
      from: ['moss_agent_tokens'],
      fields: ['moss_agent_tokens.connection', 'moss_agent_tokens.kind', 'moss_agent_tokens.expires_at', 'moss_agent_tokens.replaced_at'],
      filter: is('moss_agent_tokens.hash', 'hash'),
      limit: 1,
    },
  },
  {
    fingerprint: 'agents/changes-of',
    intent: 'What the agents of a person changed, the newest first',
    dsl: {
      from: ['moss_agent_changes'],
      fields: CHANGE,
      filter: {
        and: [
          is('moss_agent_changes.person', 'person'),
          { gte: ['moss_agent_changes.at', { $context: 'since' }] },
          { optional: { key: 'connection', then: is('moss_agent_changes.connection', 'connection') } },
        ],
      },
      sort: [{ field: 'moss_agent_changes.at', dir: 'desc' }],
      limit: 100,
    },
  },
  {
    fingerprint: 'agents/change',
    intent: 'One change of a person’s agents',
    dsl: { from: ['moss_agent_changes'], fields: CHANGE, filter: { and: [is('moss_agent_changes.id', 'id'), is('moss_agent_changes.person', 'person')] }, limit: 1 },
  },
];

const writes: readonly SeedMutation[] = [
  {
    fingerprint: 'agents/connect',
    intent: 'Keep a connection, with the hashes of what it signs in with',
    mutation: [
      { op: 'insert', table: 'moss_agent_connections', values: context(['id', 'person', 'name', 'client_id', 'client_host', 'options', 'connected_at']) },
      {
        op: 'insertEach',
        table: 'moss_agent_tokens',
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
      table: 'moss_agent_tokens',
      items: { $context: 'tokens' },
      values: { hash: { $item: 'hash' }, connection: { $context: 'connection' }, kind: { $item: 'kind' }, expires_at: { $item: 'expires_at' } },
    },
  },
  {
    fingerprint: 'agents/token-replace',
    intent: 'Mark a refresh token as replaced, where it was not yet',
    mutation: {
      op: 'update',
      table: 'moss_agent_tokens',
      set: { replaced_at: { $context: 'now' } },
      where: { and: [is('moss_agent_tokens.hash', 'hash'), { isNull: 'moss_agent_tokens.replaced_at' }] },
    },
  },
  {
    fingerprint: 'agents/used',
    intent: 'Keep when a connection was last used, where that was a while ago',
    mutation: {
      op: 'update',
      table: 'moss_agent_connections',
      set: { last_used_at: { $context: 'now' } },
      where: { and: [is('moss_agent_connections.id', 'id'), { or: [{ isNull: 'moss_agent_connections.last_used_at' }, { lt: ['moss_agent_connections.last_used_at', { $context: 'before' }] }] }] },
    },
  },
  {
    fingerprint: 'agents/options-set',
    intent: 'Change what a person lets a connection of theirs do besides',
    mutation: {
      op: 'update',
      table: 'moss_agent_connections',
      set: { options: { $context: 'options' } },
      where: { and: [is('moss_agent_connections.id', 'id'), is('moss_agent_connections.person', 'person'), LIVE] },
    },
  },
  {
    fingerprint: 'agents/revoke',
    intent: 'End a connection, and forget what it signs in with',
    mutation: [
      { op: 'update', table: 'moss_agent_connections', set: { revoked_at: { $context: 'now' } }, where: { and: [is('moss_agent_connections.id', 'id'), LIVE] } },
      { op: 'delete', table: 'moss_agent_tokens', where: is('moss_agent_tokens.connection', 'id') },
    ],
  },
  {
    fingerprint: 'agents/code-add',
    intent: 'Keep the hash of a code a person allowed',
    mutation: { op: 'insert', table: 'moss_agent_codes', values: context(['hash', 'person', 'name', 'client_id', 'client_host', 'options', 'redirect_uri', 'challenge', 'expires_at']) },
  },
  { fingerprint: 'agents/code-take', intent: 'Take a code: it is used once', mutation: { op: 'delete', table: 'moss_agent_codes', where: is('moss_agent_codes.hash', 'hash') } },
  {
    fingerprint: 'agents/change-add',
    intent: 'Keep what an agent changed',
    mutation: { op: 'insert', table: 'moss_agent_changes', values: context([...RECORDED, 'person']) },
  },
  {
    fingerprint: 'agents/change-undone',
    intent: 'Mark a change as undone, where it was not yet',
    mutation: { op: 'update', table: 'moss_agent_changes', set: { undone_by: { $context: 'by' } }, where: { and: [is('moss_agent_changes.id', 'id'), { isNull: 'moss_agent_changes.undone_by' }] } },
  },
  {
    fingerprint: 'agents/change-not-undone',
    intent: 'Take back that a change was undone, where it was not after all',
    mutation: { op: 'update', table: 'moss_agent_changes', set: { undone_by: null }, where: { and: [is('moss_agent_changes.id', 'id'), is('moss_agent_changes.undone_by', 'by')] } },
  },
  {
    fingerprint: 'agents/sweep',
    intent: 'Delete the codes and tokens that have run out, and the changes and ended connections older than they are kept',
    mutation: [
      { op: 'delete', table: 'moss_agent_codes', where: { lt: ['moss_agent_codes.expires_at', { $context: 'now' }] } },
      { op: 'delete', table: 'moss_agent_tokens', where: { lt: ['moss_agent_tokens.expires_at', { $context: 'now' }] } },
      { op: 'delete', table: 'moss_agent_changes', where: { lt: ['moss_agent_changes.at', { $context: 'kept_since' }] } },
      { op: 'delete', table: 'moss_agent_connections', where: { lt: ['moss_agent_connections.revoked_at', { $context: 'kept_since' }] } },
    ],
  },
  {
    fingerprint: 'agents/forget',
    intent: 'Delete everything of a person’s agents',
    mutation: [
      { op: 'delete', table: 'moss_agent_changes', where: is('moss_agent_changes.person', 'person') },
      { op: 'delete', table: 'moss_agent_codes', where: is('moss_agent_codes.person', 'person') },
      { op: 'delete', table: 'moss_agent_connections', where: is('moss_agent_connections.person', 'person') },
    ],
  },
];

export const AGENT_ENTRIES: readonly (SeedEntry | SeedMutation)[] = [...reads, ...writes];
