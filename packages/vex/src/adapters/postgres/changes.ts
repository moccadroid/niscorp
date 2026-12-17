import type { PgPool, PgQuery } from './introspect.js';

export const CHANGES_CHANNEL = 'vex_changes';
export const CHANGE_TRIGGER = 'vex_changed';

// `table` '*' is every table.
export type Change = { table: string; transaction?: string } | { probe: string };

export type ChangeSource = {
  /** Hears each table a committed transaction wrote. `lost` is called once if the link ends. Left out, nothing is heard. */
  listen?: (heard: (change: Change) => void, lost: () => void) => Promise<() => Promise<void>>;
  /** Sends a change `listen` hears as `{ probe: token }`. */
  probe: (token: string) => Promise<void>;
  /** Per table, a text that moves when a row of it is written: Postgres's own counts, which a server publishes within seconds of the commit. */
  counters: (tables: readonly string[]) => Promise<Map<string, string>>;
};

const ident = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const functionBody = `
BEGIN
  PERFORM pg_notify('${CHANGES_CHANNEL}', json_build_object('schema', tg_table_schema, 'table', tg_table_name, 'transaction', pg_current_xact_id()::text)::text);
  RETURN NULL;
END
`;

// Every table of the schema the role owns, other than an extension's, is told; one made later is told after the next run.
const UNTOLD_QUERY = `
  SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND pg_has_role(c.relowner, 'USAGE')
    AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = '${CHANGE_TRIGGER}')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
`;

/** Has every table of the schema tell `vex_changes` what each committed transaction wrote. Returns the tables it began telling. */
export const installChangeTriggers = async (pool: PgPool, schema = 'public'): Promise<string[]> => {
  const install = async (query: PgQuery): Promise<string[]> => {
    await query(`SELECT pg_advisory_xact_lock(hashtext('${CHANGE_TRIGGER}'))`);
    const { rows: found } = await query(
      `SELECT p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = '${CHANGE_TRIGGER}'`,
      [schema],
    );
    if (found[0]?.['prosrc'] !== functionBody) {
      await query(`CREATE OR REPLACE FUNCTION ${ident(schema)}.${CHANGE_TRIGGER}() RETURNS trigger LANGUAGE plpgsql AS $vex$${functionBody}$vex$`);
    }
    const { rows } = await query(UNTOLD_QUERY, [schema]);
    const tables = rows.map((row) => row['name'] as string);
    for (const table of tables) {
      await query(
        `CREATE TRIGGER ${CHANGE_TRIGGER} AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${ident(schema)}.${ident(table)} FOR EACH STATEMENT EXECUTE FUNCTION ${ident(schema)}.${CHANGE_TRIGGER}()`,
      );
    }
    return tables;
  };
  const tables = pool.transaction === undefined ? await install(pool.query) : await pool.transaction((tx) => install(tx.query));
  // A process already running learned at its start what the database does on a write; what changed since is not in that.
  if (tables.length > 0) await pool.query(`SELECT pg_notify($1, $2)`, [CHANGES_CHANNEL, JSON.stringify({ schema, table: '*' })]);
  return tables;
};

const changeOf = (payload: string, schema: string): Change | undefined => {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const { probe, schema: of, table, transaction } = parsed as Record<string, unknown>;
    if (typeof probe === 'string') return { probe };
    if (of !== schema || typeof table !== 'string') return undefined;
    return typeof transaction === 'string' ? { table, transaction } : { table };
  } catch {
    return undefined;
  }
};

export const changeSourceOf = (pool: PgPool, schema: string): ChangeSource => {
  const listen = pool.listen;
  return {
    ...(listen === undefined
      ? {}
      : {
          listen: (heard, lost) =>
            listen(
              CHANGES_CHANNEL,
              (payload) => {
                const change = changeOf(payload, schema);
                if (change !== undefined) heard(change);
              },
              lost,
            ),
        }),
    probe: async (token) => {
      await pool.query(`SELECT pg_notify($1, $2)`, [CHANGES_CHANNEL, JSON.stringify({ probe: token })]);
    },
    counters: async (tables) => {
      const { rows } = await pool.query(
        `SELECT relname::text AS name, concat_ws(' ', n_tup_ins, n_tup_upd, n_tup_del, n_live_tup, n_dead_tup) AS moved
         FROM pg_stat_user_tables WHERE schemaname = $1 AND relname = ANY($2::text[])`,
        [schema, [...tables]],
      );
      return new Map(rows.map((row) => [row['name'] as string, row['moved'] as string]));
    },
  };
};
