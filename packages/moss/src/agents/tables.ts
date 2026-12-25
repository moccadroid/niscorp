import type { Sequence } from '@niscorp/strata';

export const AGENT_TABLES: readonly string[] = ['moss_agent_connections', 'moss_agent_tokens', 'moss_agent_codes', 'moss_agent_changes'];

// A migration that has run is never edited (its text is checksummed): append one instead.
export const AGENTS_SEQUENCE: Sequence = {
  id: 'nisc.moss.agents',
  migrations: [
    {
      description: 'Who connected which agent, the hashes of what it signs in with, and what it changed',
      steps: [
        {
          kind: 'sql',
          sql: `CREATE TABLE moss_agent_connections (
  id           uuid PRIMARY KEY,
  person       text NOT NULL,
  name         text NOT NULL,
  client_id    text NOT NULL,
  client_host  text NOT NULL,
  options      jsonb NOT NULL,
  connected_at timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at   timestamptz
)`,
        },
        { kind: 'sql', sql: 'CREATE INDEX agent_connections_person ON moss_agent_connections (person)' },
        {
          kind: 'sql',
          sql: `CREATE TABLE moss_agent_tokens (
  hash        text PRIMARY KEY,
  connection  uuid NOT NULL REFERENCES moss_agent_connections (id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('key', 'access', 'refresh')),
  expires_at  timestamptz,
  replaced_at timestamptz
)`,
        },
        { kind: 'sql', sql: 'CREATE INDEX agent_tokens_connection ON moss_agent_tokens (connection)' },
        {
          kind: 'sql',
          sql: `CREATE TABLE moss_agent_codes (
  hash         text PRIMARY KEY,
  person       text NOT NULL,
  name         text NOT NULL,
  client_id    text NOT NULL,
  client_host  text NOT NULL,
  options      jsonb NOT NULL,
  redirect_uri text NOT NULL,
  challenge    text NOT NULL,
  expires_at   timestamptz NOT NULL
)`,
        },
        {
          kind: 'sql',
          sql: `CREATE TABLE moss_agent_changes (
  id         uuid PRIMARY KEY,
  connection uuid REFERENCES moss_agent_connections (id) ON DELETE SET NULL,
  person     text NOT NULL,
  agent      text NOT NULL,
  editor     text NOT NULL,
  title      text NOT NULL,
  thing      text NOT NULL,
  pressed    text NOT NULL,
  pressed_on jsonb,
  input      jsonb,
  fields     jsonb NOT NULL,
  is_new     boolean NOT NULL,
  made       text,
  undoes     uuid,
  undone_by  uuid,
  at         timestamptz NOT NULL
)`,
        },
        { kind: 'sql', sql: 'CREATE INDEX agent_changes_person ON moss_agent_changes (person, at DESC)' },
      ],
    },
  ],
};
