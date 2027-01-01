import { describe, it, expect, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createPglitePool } from '@niscorp/vex/pglite';
import { createMemoryCache, createPostgresCache, createTieredCache, seedCache } from '@niscorp/vex';
import type { SeedEntry, SeedMutation } from '@niscorp/vex';
import type { Sequence } from '@niscorp/strata';
import { defineApp } from '../src/manifest';
import { createServer } from '../src/server';
import { migrateTables, tableStatus } from '../src/data/migrate';
import { createDataLayer } from '../src/data/engine';
import type { NiscRuntime } from '../src/runtime';
import { pristineDatabases } from './pristine-database';

const freshDatabase = pristineDatabases();

const sql = (text: string) => ({ kind: 'sql' as const, sql: text });

const NOTES = { description: 'notes', steps: [sql('CREATE TABLE notes (id serial PRIMARY KEY, body text NOT NULL, stars integer)')] };
const AUTHOR = { description: 'notes carry an author', steps: [sql('ALTER TABLE notes ADD COLUMN author text')] };
const TAGS = { description: 'tags', steps: [sql('CREATE TABLE tags (id serial PRIMARY KEY, name text NOT NULL)')] };
const RENAME = { description: 'notes.body is now notes.text', steps: [sql('ALTER TABLE notes RENAME COLUMN body TO text')] };

const tables = (...migrations: Sequence['migrations']): Sequence[] => [{ id: 'walk.app', migrations }];

const read = (fingerprint: string, ...columns: string[]): SeedEntry => ({
  fingerprint,
  // `fields` before `from`: jsonb stores them the other way round, so a seeded row
  // matches the code by value, not by text.
  dsl: { fields: columns.map((column) => `notes.${column}`), from: ['notes'] },
});
const add = (...columns: string[]): SeedMutation => ({
  fingerprint: 'notes/add',
  mutation: { op: 'insert', table: 'notes', values: Object.fromEntries(columns.map((column) => [column, { $context: column }])) },
});

const appOf = (...entries: (SeedEntry | SeedMutation)[]) => defineApp({ charter: { public: [] }, actions: {}, entries });

const database = () => {
  const db = freshDatabase();
  const pool = createPglitePool(db);
  const runtimeOf = (sequences: Sequence[], migrations?: 'verify'): NiscRuntime => ({
    pool,
    db: pool,
    session: 'sessions',
    tables: sequences,
    ...(migrations === undefined ? {} : { migrations }),
  });
  const columns = async (): Promise<string[]> =>
    (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'notes' ORDER BY ordinal_position`)).rows.map((row) => String(row['column_name']));
  const ledger = async (): Promise<string[]> =>
    (await pool.query(`SELECT sequence || '/' || n AS ref FROM strata_ledger WHERE sequence = 'walk.app' ORDER BY n`)).rows.map((row) => String(row['ref']));
  return { runtimeOf, columns, ledger, pool };
};

const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    return await run();
  } finally {
    warn.mockRestore();
  }
};

describe('migrateTables — the step', () => {
  it('leaves every table telling a running server what was written, so a write made outside it reaches a followed read', async () => {
    const { runtimeOf, pool } = database();
    const told = async (): Promise<number> =>
      Number((await pool.query(`SELECT count(*) AS n FROM pg_trigger WHERE tgname = 'vex_changed_truncate' AND tgrelid = 'notes'::regclass`)).rows[0]?.['n']);
    await migrateTables(runtimeOf(tables(NOTES)), appOf(read('notes/all', 'id', 'body'), add('body')), { dryRun: true });
    await pool.query(`CREATE TABLE IF NOT EXISTS notes (id serial PRIMARY KEY, body text NOT NULL, stars integer)`);
    expect(await told()).toBe(0);
    await pool.query(`DROP TABLE notes`);
    await migrateTables(runtimeOf(tables(NOTES)), appOf(read('notes/all', 'id', 'body'), add('body')));
    expect(await told()).toBe(1);

    const layer = await createDataLayer({ pool, cache: createMemoryCache() });
    await layer.engine.cache.set('notes/all', { kind: 'ok', dsl: { from: ['notes'], fields: ['notes.body'] }, refresh: 'reactive', requestHash: 'written-here', createdAt: 0 });
    const seen: unknown[] = [];
    const open = new AbortController();
    await layer.engine.execute({ fingerprint: 'notes/all', context: {} }, { signal: open.signal, onChange: (response) => seen.push(response.result), callerNow: () => ({}) });
    await pool.query(`INSERT INTO notes (body) VALUES ('from elsewhere')`);
    await vi.waitFor(() => expect(seen).toEqual([[{ body: 'from elsewhere' }]]), { timeout: 3_000 });
    open.abort();
    await layer.engine.rows.stop();
  });

  it("runs every owner's tables, the app's own with them — and a verifying boot then starts, with the views and extensions the app lists", async () => {
    const { runtimeOf } = database();
    const app = defineApp({ ...appOf(read('notes/all', 'id', 'body'), add('body')), charter: { public: { actions: [], data: ['note_bodies.read'] } }, views: ['note_bodies'], viewExtensions: ['plpgsql'] });
    const BODIES = {
      description: 'the bodies anybody may read, through a function of an extension',
      steps: [
        sql("CREATE FUNCTION shout(text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT upper($1)'"),
        sql('ALTER EXTENSION plpgsql ADD FUNCTION shout(text)'),
        sql('CREATE VIEW note_bodies AS SELECT id, shout(body) AS body FROM notes'),
      ],
    };

    const unmigrated = await quietly(() => createServer(app, runtimeOf(tables(NOTES, BODIES), 'verify'))).catch((error: unknown) => error);
    expect(unmigrated).toMatchObject({ code: 'PENDING' });
    expect(String(unmigrated)).toContain('walk.app/1');

    const report = await migrateTables(runtimeOf(tables(NOTES, BODIES)), app);
    const applied = report.applied.map((migration) => migration.ref);
    expect(applied).toEqual(expect.arrayContaining(['nisc.moss/1', 'nisc.moss.sessions/1', 'nisc.vex.cache/1']));
    expect(applied.at(-1)).toBe('walk.app/2');

    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const server = await quietly(() => createServer(app, runtimeOf(tables(NOTES, BODIES), 'verify')));
      server.close();
      expect(said.mock.calls.map((call) => String(call[0]))).toContain('[moss] public reads note_bodies, a view over notes, which it is not granted.');
    } finally {
      said.mockRestore();
    }
    const unlisted = defineApp({ ...app, viewExtensions: [] });
    await expect(quietly(() => createServer(unlisted, runtimeOf(tables(NOTES, BODIES), 'verify')))).rejects.toThrow('"note_bodies" uses function shout(text) of extension plpgsql');
  });

  it('older code starts on a database newer code migrated only where the runtime names each of those migrations', async () => {
    const { runtimeOf, ledger } = database();
    const older = appOf(read('notes/all', 'id', 'body'), add('body'));
    const newTables: Sequence = { id: 'walk.tags', migrations: [TAGS] };
    await migrateTables(runtimeOf([...tables(NOTES, AUTHOR), newTables]), older);

    const back = (...migrationsAhead: string[]): NiscRuntime => ({ ...runtimeOf(tables(NOTES), 'verify'), migrationsAhead });
    await expect(quietly(() => createServer(older, back()))).rejects.toMatchObject({ code: 'TOO_NEW' });
    await expect(quietly(() => createServer(older, back('walk.app/2')))).rejects.toMatchObject({ code: 'UNKNOWN_SEQUENCE' });
    await expect(migrateTables(back('walk.tags/1'), older)).rejects.toMatchObject({ code: 'TOO_NEW' });

    const named = back('walk.app/2', 'walk.tags/1');
    expect((await tableStatus(named, older)).problems).toEqual([]);
    expect((await migrateTables(named, older)).applied).toEqual([]);
    const server = await quietly(() => createServer(older, named));
    await server.close();
    expect(await ledger()).toEqual(['walk.app/1', 'walk.app/2']);
  });

  it("the vex cache's own table may be ahead too, whichever cache the runtime has", async () => {
    const { runtimeOf, pool } = database();
    const app = appOf(read('notes/all', 'id', 'body'), add('body'));
    await migrateTables(runtimeOf(tables(NOTES)), app);
    await pool.query(`INSERT INTO strata_ledger (sequence, n, description, checksum) VALUES ('nisc.vex.cache', 99, 'of a newer vex', 'x')`);
    const caches = [undefined, createTieredCache({ l1: createMemoryCache(), l2: createPostgresCache({ pool }) })];
    for (const cache of caches) {
      const runtime = { ...runtimeOf(tables(NOTES), 'verify'), ...(cache === undefined ? {} : { cache }) };
      await expect(quietly(() => createServer(app, runtime))).rejects.toMatchObject({ code: 'TOO_NEW' });
      const server = await quietly(() => createServer(app, { ...runtime, migrationsAhead: ['nisc.vex.cache/99'] }));
      await server.close();
    }
  });

  it('naming them does not make older code fit: `migrateTables` still refuses an entry whose column is gone', async () => {
    const { runtimeOf } = database();
    await migrateTables(runtimeOf(tables(NOTES, RENAME)), appOf(read('notes/all', 'id', 'text'), add('text')), { allowRemoval: true });
    const older = appOf(read('notes/all', 'id', 'body'), add('body'));
    await expect(migrateTables({ ...runtimeOf(tables(NOTES)), migrationsAhead: ['walk.app/2'] }, older)).rejects.toMatchObject({ code: 'DOES_NOT_FIT' });
  });

  it('applies a migration that leaves every entry fitting', async () => {
    const { runtimeOf, columns } = database();
    await migrateTables(runtimeOf(tables(NOTES)), appOf(read('notes/all', 'id', 'body'), add('body')));
    const report = await migrateTables(runtimeOf(tables(NOTES, AUTHOR)), appOf(read('notes/all', 'id', 'body', 'author'), add('body', 'author')));
    expect(report.applied.map((migration) => migration.ref)).toEqual(['walk.app/2']);
    expect(report).toMatchObject({ removed: [], retyped: [], alreadyBroken: [] });
    expect(await columns()).toEqual(['id', 'body', 'stars', 'author']);
  });

  it('reads an optional condition as the engine does — its fields are checked, and it is not a refusal', async () => {
    const { runtimeOf } = database();
    const search = (column: string): SeedEntry => ({
      fingerprint: 'notes/search',
      dsl: { from: ['notes'], fields: ['notes.id'], filter: { optional: { key: 'q', then: { eq: [`notes.${column}`, { $context: 'q' }] } } } },
    });
    await expect(migrateTables(runtimeOf(tables(NOTES)), appOf(search('body')))).resolves.toMatchObject({ alreadyBroken: [] });
    const error = await migrateTables(runtimeOf(tables(NOTES)), appOf(search('gone'))).catch((e: unknown) => e);
    expect(String(error)).toContain('notes/search: Field "gone" not found');
  });

  it('refuses a migration its own code does not fit — naming the entries, applying nothing', async () => {
    const { runtimeOf, columns, ledger } = database();
    const app = appOf(read('notes/all', 'id', 'body'), add('body'));
    await migrateTables(runtimeOf(tables(NOTES)), app);

    const error = await migrateTables(runtimeOf(tables(NOTES, RENAME)), app).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'DOES_NOT_FIT' });
    expect(String(error)).toContain('notes/all: Field "body" not found on entity "notes"');
    expect(String(error)).toContain('notes/add: Unknown column "notes.body".');
    expect(await columns()).toEqual(['id', 'body', 'stars']);
    expect(await ledger()).toEqual(['walk.app/1']);
  });

  it('refuses a migration that takes away what a write is keyed on', async () => {
    const { runtimeOf, ledger } = database();
    const remove: SeedMutation = { fingerprint: 'notes/remove', mutation: { op: 'delete', table: 'notes', where: { eq: ['notes.id', { $context: 'id' }] } } };
    const app = appOf(add('body'), remove);
    await migrateTables(runtimeOf(tables(NOTES)), app);

    const renamed = { description: 'notes.id is now notes.note_id', steps: [sql('ALTER TABLE notes RENAME COLUMN id TO note_id')] };
    const error = await migrateTables(runtimeOf(tables(NOTES, renamed)), app).catch((e: unknown) => e);
    expect(String(error)).toContain('notes/remove: "notes.id" in the WHERE is not a column of "notes".');
    expect(await ledger()).toEqual(['walk.app/1']);
  });

  it('refuses a NEW entry that no migration provides for — though it never fitted this database', async () => {
    const { runtimeOf, ledger } = database();
    const before = appOf(read('notes/all', 'id', 'body'), add('body'));
    await migrateTables(runtimeOf(tables(NOTES)), before);
    (await quietly(() => createServer(before, runtimeOf(tables(NOTES))))).close(); // Its entries are seeded

    const error = await migrateTables(runtimeOf(tables(NOTES)), appOf(read('notes/all', 'id', 'body', 'author'), add('body'))).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'DOES_NOT_FIT' });
    expect(String(error)).toContain('notes/all: Field "author" not found');
    expect(await ledger()).toEqual(['walk.app/1']);
  });

  it('does not refuse for an entry that was already seeded as it is and already did not fit — it says so', async () => {
    const { runtimeOf, ledger, pool } = database();
    const deadWrite: SeedMutation = { fingerprint: 'notes/dead-write', mutation: { op: 'insert', table: 'notes', values: { gone: { $context: 'gone' } } } };
    const app = appOf(read('notes/all', 'id', 'body'), read('notes/dead', 'id', 'gone'), add('body'), deadWrite);
    await migrateTables(runtimeOf(tables(NOTES)), appOf(read('notes/all', 'id', 'body'), add('body')));
    // The copies a version that kept an app's entries in the cache table left there.
    await seedCache(createPostgresCache({ pool }), app.entries ?? []);

    // Asked through a cache with memory in front that nobody warmed, as a deployment's is in the step's own process.
    const cold = createTieredCache({ l1: createMemoryCache(), l2: createPostgresCache({ pool }) });
    const report = await migrateTables({ ...runtimeOf(tables(NOTES, TAGS)), cache: cold }, app);
    expect(report.applied.map((migration) => migration.ref)).toEqual(['walk.app/2']);
    expect(report.alreadyBroken.map((line) => line.split(':')[0])).toEqual(['notes/dead', 'notes/dead-write']);
    expect(report.alreadyBroken[0]).toContain('notes/dead: Field "gone" not found');
    expect(await ledger()).toEqual(['walk.app/1', 'walk.app/2']);
  });

  it('a row the database has but nobody seeded is not a seed: the entry is new, and refused', async () => {
    const { runtimeOf, pool } = database();
    await migrateTables(runtimeOf(tables(NOTES)), appOf(read('notes/all', 'id', 'body'), add('body')));
    const learned = read('notes/learned', 'id', 'gone');
    await createPostgresCache({ pool }).set(learned.fingerprint, { kind: 'ok', dsl: learned.dsl, createdAt: Date.now() });

    const error = await migrateTables(runtimeOf(tables(NOTES)), appOf(read('notes/all', 'id', 'body'), learned, add('body'))).catch((e: unknown) => e);
    expect(String(error)).toContain('notes/learned: Field "gone" not found');
  });

  it('says what a run removes and what it retypes, a view the app lists among them', async () => {
    const { runtimeOf } = database();
    const app = defineApp({ ...appOf(read('notes/all', 'id', 'body'), add('body')), views: ['starred', 'bodies'] });
    const VIEWS = {
      description: 'views over notes',
      steps: [sql('CREATE VIEW starred AS SELECT id, stars FROM notes'), sql('CREATE VIEW bodies AS SELECT id, body FROM notes'), sql('CREATE VIEW unlisted AS SELECT id FROM notes')],
    };
    await migrateTables(runtimeOf(tables(NOTES, TAGS, VIEWS)), app);

    const report = await migrateTables(
      runtimeOf(
        tables(NOTES, TAGS, VIEWS, {
          description: 'stars are counted wider; tags and the starred view go; bodies is made again',
          steps: [
            sql('DROP VIEW starred'),
            sql('ALTER TABLE notes ALTER COLUMN stars TYPE bigint'),
            sql('DROP TABLE tags'),
            sql('DROP VIEW bodies'),
            sql('CREATE VIEW bodies AS SELECT id, body FROM notes'),
            sql('DROP VIEW unlisted'),
          ],
        }),
      ),
      app,
      { allowRemoval: true },
    );
    expect(report.removed).toEqual(['starred', 'tags']);
    expect(report.retyped).toEqual(['notes.stars (integer → bigint)']);
  });

  it('refuses a run that leaves a listed view the boot could not read, applying nothing', async () => {
    const { runtimeOf, ledger } = database();
    const app = defineApp({ ...appOf(read('notes/all', 'id', 'body'), add('body')), views: ['sized'] });
    await migrateTables(runtimeOf(tables(NOTES)), app);

    const overCatalog = { description: 'table sizes', steps: [sql('CREATE VIEW sized AS SELECT relname, reltuples FROM pg_class')] };
    const error = await migrateTables(runtimeOf(tables(NOTES, overCatalog)), app).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'DOES_NOT_FIT' });
    expect(String(error)).toContain('"sized" uses table pg_catalog.pg_class, which vex does not follow');
    expect(await ledger()).toEqual(['walk.app/1']);

    const overNotes = { description: 'note sizes', steps: [sql('CREATE VIEW sized AS SELECT id, length(body) AS size FROM notes')] };
    await expect(migrateTables(runtimeOf(tables(NOTES, overNotes)), app)).resolves.toMatchObject({ removed: [], alreadyBroken: [] });
    expect(await ledger()).toEqual(['walk.app/1', 'walk.app/2']);
  });

  it('refuses a run that removes or retypes, unless it is allowed — naming each, applying nothing', async () => {
    const { runtimeOf, columns, ledger } = database();
    const app = appOf(read('notes/all', 'id', 'body'), add('body'));
    await migrateTables(runtimeOf(tables(NOTES)), app);

    const narrowed = { description: 'stars go wider and then go', steps: [sql('ALTER TABLE notes ALTER COLUMN stars TYPE bigint'), sql('ALTER TABLE notes DROP COLUMN stars')] };
    const error = await migrateTables(runtimeOf(tables(NOTES, narrowed)), app).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'DOES_NOT_FIT' });
    expect(String(error)).toContain('this run removes notes.stars');
    expect(String(error)).toContain('nisc migrate --allow-removal');
    expect(await columns()).toEqual(['id', 'body', 'stars']);
    expect(await ledger()).toEqual(['walk.app/1']);

    await expect(migrateTables(runtimeOf(tables(NOTES, narrowed)), app, { dryRun: true })).rejects.toMatchObject({ code: 'DOES_NOT_FIT' });
    await migrateTables(runtimeOf(tables(NOTES, narrowed)), app, { allowRemoval: true });
    expect(await columns()).toEqual(['id', 'body']);
  });

  it('a run that waited for another, and so applied nothing, says it took nothing away', async () => {
    const { runtimeOf } = database();
    const app = appOf(read('notes/all', 'id', 'body'), add('body'));
    await migrateTables(runtimeOf(tables(NOTES)), app);

    // One release, stepped twice at once: the other run gets the lock first.
    const dropped = { description: 'stars go', steps: [sql('ALTER TABLE notes DROP COLUMN stars')] };
    const runtime = runtimeOf(tables(NOTES, dropped));
    let first = true;
    const waited: NiscRuntime = {
      ...runtime,
      pool: {
        ...runtime.pool,
        transaction: async (fn) => {
          if (first) expect((await migrateTables(runtime, app, { allowRemoval: true })).removed).toEqual(['notes.stars']);
          first = false;
          if (runtime.pool.transaction === undefined) throw new Error('the test pool transacts');
          return runtime.pool.transaction(fn);
        },
      },
    };
    expect(await migrateTables(waited, app)).toMatchObject({ applied: [], removed: [], retyped: [] });
  });

  it('a dry run reports the same and applies none of it', async () => {
    const { runtimeOf, columns, ledger } = database();
    const app = appOf(read('notes/all', 'id', 'body'), add('body'));
    await migrateTables(runtimeOf(tables(NOTES)), app);

    const dropped = { description: 'stars go', steps: [sql('ALTER TABLE notes DROP COLUMN stars')] };
    const report = await migrateTables(runtimeOf(tables(NOTES, dropped)), app, { dryRun: true, allowRemoval: true });
    expect(report.applied.map((migration) => migration.ref)).toEqual(['walk.app/2']);
    expect(report.removed).toEqual(['notes.stars']);
    expect(await columns()).toEqual(['id', 'body', 'stars']);
    expect(await ledger()).toEqual(['walk.app/1']);
  });
});
