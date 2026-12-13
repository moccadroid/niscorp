import { describe, it, expect } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createUpgrader, type Sequence } from '../src';
import { migrate, readLedger, status, upgradeStore, type StrataPool, type StrataQuery } from '../src/postgres';
import { freshDatabase } from './fresh-database';

const freshPool = (): StrataPool & { db: PGlite } => {
  const db = freshDatabase();
  return {
    db,
    query: (text, values) => db.query(text, values),
    transaction: (fn) => db.transaction((tx) => fn({ query: (text, values) => tx.query(text, values) })),
  };
};

const sql = (s: string) => ({ kind: 'sql' as const, sql: s });

const columnsOf = async (pool: StrataPool, table: string): Promise<string[]> => {
  const { rows } = await pool.query(
    `SELECT column_name FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position`,
    [table],
  );
  return rows.map((r) => String(r['column_name']));
};

const cache: Sequence = {
  id: 'nisc.vex.cache',
  migrations: [
    { description: 'The cache table', steps: [sql('CREATE TABLE vex_cache (key text PRIMARY KEY)')] },
    { description: 'Rows remember their request', steps: [sql('ALTER TABLE vex_cache ADD COLUMN request_hash text')] },
  ],
};

describe('migrate — the ledger', () => {
  it('applies a fresh database in order and records every migration', async () => {
    const pool = freshPool();
    const report = await migrate(pool, [cache]);
    expect(report.applied.map((m) => m.ref)).toEqual(['nisc.vex.cache/1', 'nisc.vex.cache/2']);
    expect(await columnsOf(pool, 'vex_cache')).toEqual(['key', 'request_hash']);
    const ledger = await readLedger(pool);
    expect(ledger.map((r) => `${r.sequence}/${r.n}`)).toEqual(['nisc.vex.cache/1', 'nisc.vex.cache/2']);
    expect(ledger[0]?.description).toBe('The cache table');
  });

  it('a second run does nothing — once, not every boot', async () => {
    const pool = freshPool();
    await migrate(pool, [cache]);
    const again = await migrate(pool, [cache]);
    expect(again.applied).toEqual([]);
    expect(again.plan.applied).toEqual({ 'nisc.vex.cache': 2 });
  });

  it('an appended migration runs alone on the next boot', async () => {
    const pool = freshPool();
    await migrate(pool, [cache]);
    const grown: Sequence = { ...cache, migrations: [...cache.migrations, { description: 'Rows know their reach', steps: [sql('ALTER TABLE vex_cache ADD COLUMN reach text')] }] };
    const report = await migrate(pool, [grown]);
    expect(report.applied.map((m) => m.ref)).toEqual(['nisc.vex.cache/3']);
    expect(await columnsOf(pool, 'vex_cache')).toEqual(['key', 'request_hash', 'reach']);
  });

  it('refuses a database whose applied migration was edited in code — and changes nothing', async () => {
    const pool = freshPool();
    await migrate(pool, [cache]);
    const edited: Sequence = { ...cache, migrations: [{ description: 'The cache table', steps: [sql('CREATE TABLE vex_cache (key text PRIMARY KEY, extra int)')] }, ...cache.migrations.slice(1)] };
    await expect(migrate(pool, [edited])).rejects.toMatchObject({ code: 'EDITED' });
    expect(await columnsOf(pool, 'vex_cache')).toEqual(['key', 'request_hash']);
  });

  it('refuses a database migrated by newer code', async () => {
    const pool = freshPool();
    const newer: Sequence = { ...cache, migrations: [...cache.migrations, { description: 'Later', steps: [sql('ALTER TABLE vex_cache ADD COLUMN later text')] }] };
    await migrate(pool, [newer]);
    await expect(migrate(pool, [cache])).rejects.toMatchObject({ code: 'TOO_NEW' });
  });

  it('a failing step rolls back the WHOLE run — tables and ledger', async () => {
    const pool = freshPool();
    const broken: Sequence = {
      id: 'acme.app',
      migrations: [
        { description: 'People', steps: [sql('CREATE TABLE people (id text PRIMARY KEY)')] },
        { description: 'Broken', steps: [sql('ALTER TABLE nowhere ADD COLUMN x int')] },
      ],
    };
    const error = await migrate(pool, [cache, broken]).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'STEP_FAILED' });
    expect(String(error)).toContain('acme.app/2');
    expect(await columnsOf(pool, 'vex_cache')).toEqual([]);
    expect(await columnsOf(pool, 'people')).toEqual([]);
    expect(await readLedger(pool)).toEqual([]);
  });

  it('verify mode refuses pending work instead of doing it', async () => {
    const pool = freshPool();
    const error = await migrate(pool, [cache], { mode: 'verify' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'PENDING' });
    expect(String(error)).toContain('nisc.vex.cache/1');
    expect(await columnsOf(pool, 'vex_cache')).toEqual([]);
    await migrate(pool, [cache]);
    await expect(migrate(pool, [cache], { mode: 'verify' })).resolves.toMatchObject({ applied: [] });
  });

  it('verify needs no DDL rights: it reads the ledger and creates nothing', async () => {
    const pool = freshPool();
    await pool.db.exec('CREATE ROLE app_runtime; GRANT USAGE ON SCHEMA public TO app_runtime; REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await pool.db.exec('SET ROLE app_runtime');
    await expect(migrate(pool, [cache], { mode: 'verify' })).rejects.toMatchObject({ code: 'PENDING' });
    expect(await columnsOf(pool, 'strata_ledger')).toEqual([]);
    await pool.db.exec('RESET ROLE');
    await migrate(pool, [cache]);
    await pool.db.exec('GRANT SELECT ON strata_ledger TO app_runtime; SET ROLE app_runtime');
    await expect(migrate(pool, [cache], { mode: 'verify' })).resolves.toMatchObject({ applied: [] });
  });

  it('applying to a database that is up to date only reads — no lock, no transaction, no DDL', async () => {
    const pool = freshPool();
    await migrate(pool, [cache]);
    const sent: string[] = [];
    const watched: StrataPool = {
      query: (text, values) => {
        sent.push(text);
        return pool.query(text, values);
      },
      transaction: () => Promise.reject(new Error('a run with nothing to do opened a transaction')),
    };
    expect((await migrate(watched, [cache])).applied).toEqual([]);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((text) => /^\s*SELECT\b/i.test(text))).toBe(true);
  });

  it('a run leaves no timeout of its own on the connection', async () => {
    const db = freshDatabase();
    const before = (await db.query<{ lock_timeout: string }>('SHOW lock_timeout')).rows[0];
    const statementBefore = (await db.query<{ statement_timeout: string }>('SHOW statement_timeout')).rows[0];
    await migrate(db, [cache], { lockTimeoutMs: 1234, statementTimeoutMs: 5678 });
    expect((await db.query('SHOW lock_timeout')).rows[0]).toEqual(before);
    expect((await db.query('SHOW statement_timeout')).rows[0]).toEqual(statementBefore);
  });

  it('with `complete`, a sequence the ledger records and the code does not name is refused', async () => {
    const pool = freshPool();
    const notes: Sequence = { id: 'acme.notes', migrations: [{ description: 'Notes', steps: [sql('CREATE TABLE notes (id text PRIMARY KEY)')] }] };
    await migrate(pool, [cache, notes]);
    await expect(migrate(pool, [cache])).resolves.toMatchObject({ applied: [] });
    const error = await migrate(pool, [cache], { complete: true }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'UNKNOWN_SEQUENCE' });
    expect(String(error)).toContain('acme.notes: the database records 1 of its migration');
    await expect(migrate(pool, [cache], { complete: true, mode: 'verify' })).rejects.toMatchObject({ code: 'UNKNOWN_SEQUENCE' });
    expect((await status(pool, [cache], { complete: true })).problems.map((p) => p.code)).toEqual(['UNKNOWN_SEQUENCE']);
  });

  it('with `complete`, a renamed sequence is refused instead of running its first migration again', async () => {
    const pool = freshPool();
    await migrate(pool, [cache]);
    const renamed: Sequence = { ...cache, id: 'nisc.vex.entries' };
    await expect(migrate(pool, [renamed], { complete: true })).rejects.toMatchObject({ code: 'UNKNOWN_SEQUENCE' });
    expect((await readLedger(pool)).map((row) => row.sequence)).toEqual(['nisc.vex.cache', 'nisc.vex.cache']);
  });

  it('a pool that cannot transact is refused with the reason', async () => {
    const pool = freshPool();
    await expect(migrate({ query: pool.query }, [cache])).rejects.toMatchObject({ code: 'NO_TRANSACTION' });
  });

  it('a PGlite works as it is — its methods are called on it, never taken off it', async () => {
    const db = freshDatabase();
    expect((await migrate(db, [cache])).applied.map((m) => m.ref)).toEqual(['nisc.vex.cache/1', 'nisc.vex.cache/2']);
    expect((await migrate(db, [cache])).applied).toEqual([]);
    expect((await status(db, [cache])).pending).toEqual([]);
    expect((await readLedger(db)).map((row) => `${row.sequence}/${row.n}`)).toEqual(['nisc.vex.cache/1', 'nisc.vex.cache/2']);
  });

  it('a transaction whose `query` needs its receiver works — a client handed through as it is', async () => {
    const db = freshDatabase();
    const clientOver = (inner: { query: StrataQuery }) => ({
      inner,
      query(this: { inner: { query: StrataQuery } }, text: string, values?: unknown[]) {
        return this.inner.query(text, values);
      },
    });
    const pool: StrataPool = {
      query: (text, values) => db.query(text, values),
      transaction: (fn) => db.transaction((tx) => fn(clientOver({ query: (text, values) => tx.query(text, values) }))),
    };
    expect((await migrate(pool, [cache])).applied.map((m) => m.ref)).toEqual(['nisc.vex.cache/1', 'nisc.vex.cache/2']);
    expect(await columnsOf(pool, 'vex_cache')).toEqual(['key', 'request_hash']);
  });

  it('status plans without touching anything — not even the ledger table', async () => {
    const pool = freshPool();
    const plan = await status(pool, [cache]);
    expect(plan.pending.map((m) => m.ref)).toEqual(['nisc.vex.cache/1', 'nisc.vex.cache/2']);
    expect(await columnsOf(pool, 'strata_ledger')).toEqual([]);
  });

  it('the ledger can live under another name and schema', async () => {
    const pool = freshPool();
    await migrate(pool, [cache], { table: 'migrations', schema: 'ops' });
    expect((await readLedger(pool, { table: 'migrations', schema: 'ops' })).length).toBe(2);
    expect(await readLedger(pool)).toEqual([]);
  });
});

describe('migrate — a guard, and a dry run', () => {
  const sees = async (tx: { query: StrataQuery }, table: string): Promise<boolean> =>
    (await tx.query('SELECT to_regclass($1) IS NOT NULL AS present', [table])).rows[0]?.['present'] === true;

  it('the guard is asked inside the run, after the last step, and sees what the steps left', async () => {
    const pool = freshPool();
    const seen: boolean[] = [];
    const told: string[][] = [];
    const guard = async (tx: { query: StrataQuery }, run: { applied: readonly { ref: string }[] }) => {
      seen.push(await sees(tx, 'vex_cache'));
      told.push(run.applied.map((m) => m.ref));
      return [];
    };
    const report = await migrate(pool, [cache], { guard });
    expect(seen).toEqual([true]);
    expect(report.applied.map((m) => m.ref)).toEqual(['nisc.vex.cache/1', 'nisc.vex.cache/2']);
    await migrate(pool, [cache], { guard });
    expect(told).toEqual([['nisc.vex.cache/1', 'nisc.vex.cache/2'], []]);
  });

  it('a sentence from the guard refuses the run — tables and ledger untouched', async () => {
    const pool = freshPool();
    const error = await migrate(pool, [cache], { guard: async () => ['notes/all reads notes.body, which is not there'] }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'DOES_NOT_FIT' });
    expect(String(error)).toContain('notes/all reads notes.body');
    expect(await columnsOf(pool, 'vex_cache')).toEqual([]);
    expect(await readLedger(pool)).toEqual([]);
  });

  it('the guard is asked when nothing is pending too — and may refuse', async () => {
    const pool = freshPool();
    await migrate(pool, [cache]);
    await expect(migrate(pool, [cache], { guard: async () => ['what runs here does not fit'] })).rejects.toMatchObject({ code: 'DOES_NOT_FIT' });
  });

  it('a dry run says what would be applied and applies none of it', async () => {
    const pool = freshPool();
    const report = await migrate(pool, [cache], { dryRun: true });
    expect(report.applied.map((m) => m.ref)).toEqual(['nisc.vex.cache/1', 'nisc.vex.cache/2']);
    expect(await columnsOf(pool, 'vex_cache')).toEqual([]);
    expect(await readLedger(pool)).toEqual([]);
    expect((await migrate(pool, [cache])).applied).toHaveLength(2);
  });

  it('a dry run is refused by the guard like a real one', async () => {
    const pool = freshPool();
    await expect(migrate(pool, [cache], { dryRun: true, guard: async () => ['no'] })).rejects.toMatchObject({ code: 'DOES_NOT_FIT' });
  });
});

describe('adoption — a database created the old way', () => {
  const baseline: Sequence = {
    id: 'nisc.vex.cache',
    migrations: [
      {
        description: 'The vex cache table, converged from any earlier shape',
        steps: [
          sql('CREATE TABLE IF NOT EXISTS vex_cache (key text PRIMARY KEY, request_hash text, refresh text)'),
          sql('ALTER TABLE vex_cache ADD COLUMN IF NOT EXISTS request_hash text'),
          sql('ALTER TABLE vex_cache ADD COLUMN IF NOT EXISTS refresh text'),
        ],
      },
    ],
  };

  it('an older deployment (missing a later column) converges and is recorded', async () => {
    const pool = freshPool();
    await pool.query('CREATE TABLE vex_cache (key text PRIMARY KEY, request_hash text)');
    await pool.query(`INSERT INTO vex_cache (key) VALUES ('kept')`);
    const report = await migrate(pool, [baseline]);
    expect(report.applied.map((m) => m.ref)).toEqual(['nisc.vex.cache/1']);
    expect(await columnsOf(pool, 'vex_cache')).toEqual(['key', 'request_hash', 'refresh']);
    const { rows } = await pool.query('SELECT key FROM vex_cache');
    expect(rows).toEqual([{ key: 'kept' }]);
  });

  it('a fresh database gets the same shape from the same baseline', async () => {
    const pool = freshPool();
    await migrate(pool, [baseline]);
    expect(await columnsOf(pool, 'vex_cache')).toEqual(['key', 'request_hash', 'refresh']);
  });
});

describe('upgradeStore — rows that hold documents', () => {
  const grammar = (migrations: Sequence['migrations']): Sequence => ({ id: 'acme.forms', documents: { form: {} }, migrations });
  const renameTitle = {
    description: 'title → heading',
    steps: [
      {
        kind: 'document' as const,
        at: 'acme.forms/form',
        transform: ({ document }: { document: Record<string, unknown> }) => {
          const { title, ...rest } = document;
          return title === undefined ? document : { ...rest, heading: title };
        },
      },
    ],
  };
  const transform = (config: unknown, source: unknown): unknown => (typeof config === 'function' ? config(source) : source);
  const store = { table: 'forms', column: 'definition', stamp: 'grammar', kind: 'acme.forms/form', key: ['id'] };

  const withForms = async () => {
    const pool = freshPool();
    await pool.query(`CREATE TABLE forms (id text PRIMARY KEY, definition jsonb NOT NULL, grammar jsonb NOT NULL DEFAULT '{}'::jsonb)`);
    await pool.query(`INSERT INTO forms (id, definition) VALUES ('a', '{"title":"Sign up"}'), ('b', '{"title":"Contact"}')`);
    await pool.query(`INSERT INTO forms (id, definition, grammar) VALUES ('c', '{"heading":"Already"}', '{"acme.forms":1}')`);
    return pool;
  };

  it('rewrites the rows that are behind, stamps them current, leaves the current ones alone', async () => {
    const pool = await withForms();
    const upgrader = await createUpgrader([grammar([renameTitle])], { transform });
    const report = await upgradeStore(pool, store, upgrader);
    expect(report).toEqual({ total: 3, upgraded: 2, applied: { 'acme.forms/1': 2 } });
    const { rows } = await pool.query('SELECT id, definition, grammar FROM forms ORDER BY id');
    expect(rows).toEqual([
      { id: 'a', definition: { heading: 'Sign up' }, grammar: { 'acme.forms': 1 } },
      { id: 'b', definition: { heading: 'Contact' }, grammar: { 'acme.forms': 1 } },
      { id: 'c', definition: { heading: 'Already' }, grammar: { 'acme.forms': 1 } },
    ]);
    expect(await upgradeStore(pool, store, upgrader)).toEqual({ total: 3, upgraded: 0, applied: {} });
  });

  it('a PGlite works as it is here too', async () => {
    const { db } = await withForms();
    const upgrader = await createUpgrader([grammar([renameTitle])], { transform });
    expect(await upgradeStore(db, store, upgrader)).toEqual({ total: 3, upgraded: 2, applied: { 'acme.forms/1': 2 } });
  });

  it('a row keeps its stamp entry for a grammar the upgrader was not given — its migration is not run twice', async () => {
    const pool = freshPool();
    await pool.query(`CREATE TABLE forms (id text PRIMARY KEY, definition jsonb NOT NULL, grammar jsonb NOT NULL DEFAULT '{}'::jsonb)`);
    await pool.query(`INSERT INTO forms (id, definition, grammar) VALUES ('a', '{"title":"Seats","price":1200}', '{"acme.forms":0,"acme.prices":1}')`);
    const prices: Sequence = {
      id: 'acme.prices',
      documents: {},
      migrations: [
        {
          description: 'price: whole units → cents',
          steps: [{ kind: 'document', at: 'acme.forms/form', transform: ({ document }: { document: Record<string, unknown> }) => ({ ...document, price: Number(document['price']) * 100 }) }],
        },
      ],
    };
    const row = async () => (await pool.query('SELECT definition, grammar FROM forms')).rows[0];

    const formsOnly = await createUpgrader([grammar([renameTitle])], { transform });
    expect(await upgradeStore(pool, store, formsOnly)).toEqual({ total: 1, upgraded: 1, applied: { 'acme.forms/1': 1 } });
    expect(await row()).toEqual({ definition: { heading: 'Seats', price: 1200 }, grammar: { 'acme.forms': 1, 'acme.prices': 1 } });

    const both = await createUpgrader([grammar([renameTitle]), prices], { transform });
    expect(await upgradeStore(pool, store, both)).toEqual({ total: 1, upgraded: 0, applied: {} });
    expect(await row()).toEqual({ definition: { heading: 'Seats', price: 1200 }, grammar: { 'acme.forms': 1, 'acme.prices': 1 } });
  });

  it('a row whose stamp entry is not a number is left as it is and named in `unread`; the pass goes on', async () => {
    const pool = await withForms();
    await pool.query(`DELETE FROM forms WHERE id <> 'a'`);
    await pool.query(`INSERT INTO forms (id, definition, grammar) VALUES ('e', '{"title":"Five"}', '{"acme.forms":"five"}')`);
    const upgrader = await createUpgrader([grammar([renameTitle])], { transform });
    expect(await upgradeStore(pool, store, upgrader)).toEqual({ total: 2, upgraded: 1, applied: { 'acme.forms/1': 1 }, unread: ['id="e"'] });
    const { rows } = await pool.query(`SELECT definition, grammar FROM forms WHERE id = 'e'`);
    expect(rows[0]).toEqual({ definition: { title: 'Five' }, grammar: { 'acme.forms': 'five' } });
  });

  it('a stamp column that is not jsonb is not read as "no stamp": its rows are named, not migrated again', async () => {
    const pool = freshPool();
    await pool.query(`CREATE TABLE forms (id text PRIMARY KEY, definition jsonb NOT NULL, grammar text)`);
    await pool.query(`INSERT INTO forms (id, definition, grammar) VALUES ('a', '{"heading":"Done"}', '{"acme.forms":1}'), ('b', '{"title":"New"}', NULL)`);
    const upgrader = await createUpgrader([grammar([renameTitle])], { transform });
    expect(await upgradeStore(pool, store, upgrader)).toEqual({ total: 2, upgraded: 1, applied: { 'acme.forms/1': 1 }, unread: ['id="a"'] });
    const { rows } = await pool.query(`SELECT id, definition FROM forms ORDER BY id`);
    expect(rows).toEqual([
      { id: 'a', definition: { heading: 'Done' } },
      { id: 'b', definition: { heading: 'New' } },
    ]);
  });

  it('a key that does not come back exactly as stored is named in `unread`, and nothing is written to its row', async () => {
    const pool = freshPool();
    await pool.query(`CREATE TABLE forms (at timestamptz PRIMARY KEY, definition jsonb NOT NULL, grammar jsonb)`);
    await pool.query(`INSERT INTO forms (at, definition) VALUES ('2026-03-01 10:00:00.123456+00', '{"title":"Lossy"}')`);
    const upgrader = await createUpgrader([grammar([renameTitle])], { transform });
    const report = await upgradeStore(pool, { ...store, key: ['at'] }, upgrader);
    expect(report).toMatchObject({ total: 1, upgraded: 0, applied: {}, unread: [expect.stringContaining('at=')] });
    const { rows } = await pool.query(`SELECT definition FROM forms`);
    expect(rows[0]?.['definition']).toEqual({ title: 'Lossy' });
  });

  it('a store whose rows are all current reads no document', async () => {
    const pool = await withForms();
    const upgrader = await createUpgrader([grammar([renameTitle])], { transform });
    await upgradeStore(pool, store, upgrader);
    const statements: string[] = [];
    const watched: StrataPool = {
      query: (text, values) => pool.query(text, values),
      transaction: (fn) => pool.db.transaction((tx) => fn({ query: (text, values) => (statements.push(text), tx.query(text, values)) })),
    };
    expect(await upgradeStore(watched, store, upgrader)).toEqual({ total: 3, upgraded: 0, applied: {} });
    expect(statements.filter((text) => text.includes('"definition"'))).toEqual([]);
  });

  it('a row written by newer code refuses the whole pass — nothing is rewritten', async () => {
    const pool = await withForms();
    await pool.query(`INSERT INTO forms (id, definition, grammar) VALUES ('z', '{"heading":"From the future"}', '{"acme.forms":7}')`);
    const upgrader = await createUpgrader([grammar([renameTitle])], { transform });
    const error = await upgradeStore(pool, store, upgrader).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'TOO_NEW' });
    expect(String(error)).toContain('forms (id="z")');
    const { rows } = await pool.query(`SELECT definition FROM forms WHERE id = 'a'`);
    expect(rows[0]?.['definition']).toEqual({ title: 'Sign up' });
  });
});
