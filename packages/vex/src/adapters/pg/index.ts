import pg from 'pg';
import type { PgPool, PgQuery } from '../postgres/introspect.js';
import type { TypeParsers } from '../postgres/date-parsers.js';

export { RAW_DATE_PARSERS } from '../postgres/date-parsers.js';

type QueryConfig = {
  text: string;
  values?: unknown[];
  types?: { getTypeParser: (oid: number, format?: 'text' | 'binary') => (value: string) => unknown };
};

type Queryable = {
  query: (config: QueryConfig) => Promise<{ rows: Record<string, unknown>[]; fields: Array<{ name: string; dataTypeID: number }> }>;
};

type Notification = { channel: string; payload?: string };

type NodePostgresClient = Queryable & {
  release: (destroy?: boolean) => void;
  on?: {
    (event: 'error' | 'end', listener: () => void): unknown;
    (event: 'notification', listener: (message: Notification) => void): unknown;
  };
  off?: {
    (event: 'error' | 'end', listener: () => void): unknown;
    (event: 'notification', listener: (message: Notification) => void): unknown;
  };
};

type NodePostgresPool = Queryable & { connect: () => Promise<NodePostgresClient>; options?: { max?: number } };

const ignore = (): void => {};

const queryOn = (target: Queryable, parsers: TypeParsers | undefined): PgQuery => {
  // A query's own `types` replaces pg's lookup entirely, so every OID the
  // parsers leave out falls back to pg's.
  const types =
    parsers === undefined
      ? undefined
      : { getTypeParser: (oid: number, format?: 'text' | 'binary') => parsers[oid] ?? pg.types.getTypeParser(oid, format) };
  return async (text, values) => {
    const { rows, fields } = await target.query({ text, ...(values === undefined ? {} : { values }), ...(types === undefined ? {} : { types }) });
    return { rows, fields: fields.map(({ name, dataTypeID }) => ({ name, dataTypeID })) };
  };
};

// The connection is the pool's for as long as it listens, and is ended, not given back, after. A pool of one
// connection does not listen: every other query would wait for it.
const listenOn =
  (pool: NodePostgresPool): NonNullable<PgPool['listen']> =>
  async (channel, heard, lost) => {
    const client = await pool.connect();
    let listening = true;
    const hear = (message: Notification): void => {
      if (message.channel === channel) heard(message.payload ?? '');
    };
    const end = (): void => {
      if (!listening) return;
      listening = false;
      client.off?.('notification', hear);
      lost();
    };
    client.on?.('notification', hear);
    client.on?.('error', end);
    client.on?.('end', end);
    const close = async (): Promise<void> => {
      const wasListening = listening;
      listening = false;
      client.off?.('notification', hear);
      client.off?.('end', end);
      if (wasListening) await client.query({ text: 'UNLISTEN *' }).catch(ignore);
      client.off?.('error', end);
      client.on?.('error', ignore);
      client.release(true);
    };
    try {
      await client.query({ text: `LISTEN "${channel.replaceAll('"', '""')}"` });
    } catch (error) {
      await close();
      throw error;
    }
    return close;
  };

export const createPgPool = (pool: NodePostgresPool, parsers?: TypeParsers): PgPool => ({
  query: queryOn(pool, parsers),
  ...((pool.options?.max ?? 10) > 1 ? { listen: listenOn(pool) } : {}),
  transaction: async (fn) => {
    const client = await pool.connect();
    // Node ends the process on an `error` event nobody listens to. The next query on a lost connection fails anyway.
    client.on?.('error', ignore);
    let broken = false;
    try {
      await client.query({ text: 'BEGIN' });
      const result = await fn({ query: queryOn(client, parsers) });
      await client.query({ text: 'COMMIT' });
      return result;
    } catch (error) {
      await client.query({ text: 'ROLLBACK' }).catch(() => {
        broken = true;
      });
      throw error;
    } finally {
      client.off?.('error', ignore);
      // Given back with its transaction still open, the next caller's writes would run inside it and never be saved.
      client.release(broken);
    }
  },
});
