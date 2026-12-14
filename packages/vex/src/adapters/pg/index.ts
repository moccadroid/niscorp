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

type NodePostgresClient = Queryable & {
  release: (destroy?: boolean) => void;
  on?: (event: 'error', listener: () => void) => unknown;
  off?: (event: 'error', listener: () => void) => unknown;
};

type NodePostgresPool = Queryable & { connect: () => Promise<NodePostgresClient> };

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

export const createPgPool = (pool: NodePostgresPool, parsers?: TypeParsers): PgPool => ({
  query: queryOn(pool, parsers),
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
