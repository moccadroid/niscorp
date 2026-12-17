import { afterAll, beforeAll, afterEach, describe, expect, it } from 'vitest';
import { createPglitePool } from '../../src/adapters/pglite/index.js';
import { createPostgresAdapter } from '../../src/adapters/postgres/index.js';
import { createMemoryCache } from '../../src/cache/memory.js';
import { seedCache } from '../../src/cache/seed.js';
import type { SeedEntry } from '../../src/cache/seed.js';
import { tablesChangedBy } from '../../src/engine/affects.js';
import { createQueryEngine } from '../../src/engine/runtime.js';
import { handleQuery } from '../../src/handler.js';
import type { DatabaseAdapter } from '../../src/adapters/adapter.types.js';
import type { Filter } from '../../src/schemas/filter.schema.js';
import { executeWrites } from '../../src/mutations/engine.js';
import type { MutationDefinition } from '../../src/mutations/schema.js';
import type { QueryResponse } from '../../src/schemas/request.schema.js';
import type { ScopePolicy } from '../../src/scope/scope.types.js';
import type { QueryEngine } from '../../src/types.js';
import { freshDatabase } from '../fresh-database';

const A = '00000000-0000-0000-0000-00000000000a';
const B = '00000000-0000-0000-0000-00000000000b';

// Every `note_*` table has the same columns, and its own trigger.
const NOTES = ['plain', 'fills', 'logs', 'calls', 'quoted', 'onlysays', 'sql', 'moves', 'lowers', 'takes', 'swaps', 'umlaut', 'named', 'ends', 'looks', 'does', 'into'];
const DDL = `
  CREATE TABLE people (id TEXT PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE codes (code TEXT PRIMARY KEY, label TEXT NOT NULL);
  CREATE TABLE posts (
    id TEXT PRIMARY KEY, person TEXT REFERENCES people (id) ON DELETE CASCADE, code TEXT REFERENCES codes (code) ON UPDATE CASCADE,
    owner UUID, place INTEGER, open BOOLEAN, big BIGINT, word VARCHAR(20), body TEXT NOT NULL DEFAULT ''
  );
  CREATE COLLATION loose (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
  CREATE TABLE seen (person TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT '', n INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE mails (id TEXT PRIMARY KEY, email TEXT NOT NULL, low TEXT GENERATED ALWAYS AS (lower(email)) STORED UNIQUE);
  CREATE TABLE spelled (id TEXT NOT NULL, email TEXT NOT NULL);
  CREATE UNIQUE INDEX spelled_email ON spelled (email COLLATE loose);
  CREATE TABLE nicks (id TEXT PRIMARY KEY, nick TEXT COLLATE loose);
  CREATE VIEW posts_read AS SELECT id, person, body FROM posts;
  ${NOTES.map((name) => `CREATE TABLE note_${name} (id TEXT PRIMARY KEY, person TEXT, body TEXT NOT NULL DEFAULT '');`).join('\n')}
  CREATE FUNCTION touch_all() RETURNS void LANGUAGE sql AS $$ UPDATE note_calls SET body = 'touched' $$;
  CREATE FUNCTION "Touch All"() RETURNS void LANGUAGE sql AS $$ UPDATE note_quoted SET body = 'touched' $$;
  CREATE FUNCTION Übertrag() RETURNS void LANGUAGE sql AS $$ UPDATE note_umlaut SET body = 'touched' $$;
  CREATE FUNCTION touch_looks() RETURNS integer LANGUAGE sql AS $$ UPDATE note_looks SET body = 'touched' RETURNING 1 $$;
  CREATE VIEW looks_seen AS SELECT touch_looks() AS n;
  CREATE FUNCTION umlaut() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM Übertrag(); RETURN NULL; END $$;
  CREATE FUNCTION named() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE "it's" text; BEGIN "it's" := NEW.id; UPDATE note_named SET body = 'touched' WHERE id <> "it's"; RETURN NULL; END $$;
  CREATE FUNCTION ends() RETURNS trigger LANGUAGE plpgsql AS E'BEGIN -- note\r UPDATE note_ends SET body = ''touched''; RETURN NULL; END';
  CREATE FUNCTION looks() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM n FROM looks_seen; RETURN NULL; END $$;
  CREATE TRIGGER t AFTER INSERT ON note_umlaut FOR EACH ROW EXECUTE FUNCTION umlaut();
  CREATE TRIGGER t AFTER INSERT ON note_named FOR EACH ROW EXECUTE FUNCTION named();
  CREATE TRIGGER t AFTER INSERT ON note_ends FOR EACH ROW EXECUTE FUNCTION ends();
  CREATE TRIGGER t AFTER INSERT ON note_looks FOR EACH ROW EXECUTE FUNCTION looks();
  CREATE FUNCTION does() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN DO 'BEGIN UPDATE note_does SET body = ''touched''; END'; RETURN NULL; END $$;
  CREATE FUNCTION into_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN SELECT 'a', 'ben', 'x' WHERE 1 > INTO NEW .5; RETURN NEW; END $$;
  CREATE TRIGGER t AFTER INSERT ON note_does FOR EACH ROW EXECUTE FUNCTION does();
  CREATE TRIGGER t BEFORE INSERT ON note_into FOR EACH ROW EXECUTE FUNCTION into_row();
  CREATE FUNCTION fills() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.body := coalesce(nullif(NEW.body, ''), lower('FILLED')); RETURN NEW; END $$;
  CREATE FUNCTION logs() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE note_logs SET body = 'touched' WHERE id <> NEW.id AND body <> 'touched'; RETURN NULL; END $$;
  CREATE FUNCTION calls() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM touch_all(); RETURN NULL; END $$;
  CREATE FUNCTION quoted() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM "Touch All"(); RETURN NULL; END $$;
  CREATE FUNCTION onlysays() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN /* never an update */ RAISE NOTICE 'update '' delete'; -- insert
    RETURN NEW; END $$;
  CREATE FUNCTION moves() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.person := 'ben'; RETURN NEW; END $$;
  CREATE FUNCTION lowers() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.id := lower(NEW.id); RETURN NEW; END $$;
  CREATE FUNCTION takes() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW := jsonb_populate_record(NEW, TG_ARGV[0]::jsonb); RETURN NEW; END $$;
  CREATE FUNCTION swaps() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE r record; BEGIN SELECT lower(NEW.id), 'ben', NEW.body INTO r; RETURN r; END $$;
  CREATE TRIGGER t BEFORE INSERT ON note_lowers FOR EACH ROW EXECUTE FUNCTION lowers();
  CREATE TRIGGER t BEFORE INSERT ON note_takes FOR EACH ROW EXECUTE FUNCTION takes('{"id": "a"}');
  CREATE TRIGGER t BEFORE INSERT ON note_swaps FOR EACH ROW EXECUTE FUNCTION swaps();
  CREATE TRIGGER t BEFORE INSERT OR UPDATE ON note_fills FOR EACH ROW EXECUTE FUNCTION fills();
  CREATE TRIGGER t AFTER INSERT ON note_logs FOR EACH ROW EXECUTE FUNCTION logs();
  CREATE TRIGGER t AFTER INSERT ON note_calls FOR EACH ROW EXECUTE FUNCTION calls();
  CREATE TRIGGER t AFTER INSERT ON note_quoted FOR EACH ROW EXECUTE FUNCTION quoted();
  CREATE TRIGGER t BEFORE INSERT ON note_onlysays FOR EACH ROW EXECUTE FUNCTION onlysays();
  CREATE TRIGGER t BEFORE UPDATE ON note_sql FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger();
  CREATE TRIGGER t BEFORE UPDATE ON note_moves FOR EACH ROW EXECUTE FUNCTION moves();
`;
const ROWS = `
  INSERT INTO people VALUES ('ada', 'Ada'), ('ben', 'Ben');
  INSERT INTO codes VALUES ('x', 'X'), ('y', 'Y'), ('free', 'Free');
  INSERT INTO posts (id, person, code, owner, place, open, big, word) VALUES
    ('pa', 'ada', 'x', '${A}', 1, true, 1, 'a'), ('pb', 'ben', 'y', '${B}', 2, false, 2, 'b');
  INSERT INTO seen VALUES ('ada', 'k', 1), ('ben', 'k', 1);
  INSERT INTO mails (id, email) VALUES ('a', 'Ada');
  INSERT INTO spelled VALUES ('a', 'ada');
  INSERT INTO nicks VALUES ('na', 'ada'), ('nb', 'ben');
  ${NOTES.map((name) => `INSERT INTO note_${name} VALUES ('a', 'ada', 'old'), ('b', 'ben', 'old');`).join('\n')}
`;
const ALL = ['people', 'codes', 'posts', 'seen', 'nicks', 'mails', 'spelled', ...NOTES.map((name) => `note_${name}`)];

const open: ScopePolicy = { default: 'allow', entities: {} };
const me = { $scope: 'me' };

const db = freshDatabase();
const inner = createPostgresAdapter({ pool: createPglitePool(db) });

beforeAll(async () => {
  await db.exec(DDL);
}, 60_000);
afterAll(() => db.close());

let engine: QueryEngine | undefined;
let reads = 0;

afterEach(() => engine?.rows.stop());

type Read = { from: [string, ...string[]]; filter?: Filter; fields?: string[]; scope?: Record<string, unknown>; policy?: ScopePolicy };
type Write = { scope?: Record<string, unknown>; policy?: ScopePolicy; context?: Record<string, unknown> };

// How often the read was asked again after the write, and what its follower was told.
const after = async (read: Read, write: MutationDefinition, by: Write = {}, adapter: DatabaseAdapter = inner): Promise<{ asked: number; told: unknown }> => {
  await db.exec(`SET session_replication_role = replica; TRUNCATE ${ALL.join(', ')} CASCADE; ${ROWS} SET session_replication_role = origin;`);
  await engine?.rows.stop();
  const fields = read.fields ?? [`${read.from[0]}.id`, `${read.from[0]}.body`];
  const dsl: SeedEntry['dsl'] = { from: read.from, fields, ...(read.filter === undefined ? {} : { filter: read.filter }) };
  const cache = createMemoryCache();
  await seedCache(cache, [{ fingerprint: 'read', refresh: 'reactive', dsl }]);
  engine = createQueryEngine({
    adapter: { ...adapter, execute: (query, params) => { reads += 1; return adapter.execute(query, params); } },
    cache,
    config: { views: ['posts_read'] },
    rows: { debounceMs: 1 },
  });
  const schema = await engine.introspect();
  let told: unknown;
  const answered = await handleQuery({ engine, locked: true, scopePolicy: read.policy ?? open }, { fingerprint: 'read', context: {} }, read.scope ?? { me: 'ada' }, {
    signal: new AbortController().signal,
    onChange: (response: QueryResponse) => { told = response.result; },
  });
  expect(answered.status).toBe(200);
  reads = 0;
  const policy = by.policy ?? open;
  const writes = await executeWrites(createPglitePool(db), write, { context: by.context ?? {}, scope: by.scope ?? { me: 'ben' }, policy, schema });
  engine.invalidate(tablesChangedBy(writes, schema), writes);
  await new Promise((resolve) => setTimeout(resolve, 25));
  return { asked: reads, told };
};

const mine = (table: string): Read => ({ from: [table], filter: { eq: [`${table}.person`, me] } });
const insertInto = (table: string, person: string): MutationDefinition => ({ op: 'insert', table, values: { id: 'new', person, body: 'new' } });
const updateIn = (table: string, where: Filter, set: Record<string, string> = { body: 'new' }): MutationDefinition => ({ op: 'update', table, set, where });

describe('a write that cannot change a followed read does not ask it again', () => {
  it("another person's row inserted, changed or deleted is not read by mine", async () => {
    expect((await after(mine('note_plain'), insertInto('note_plain', 'ben'))).asked).toBe(0);
    expect((await after(mine('note_plain'), updateIn('note_plain', { eq: ['note_plain.person', me] }))).asked).toBe(0);
    expect((await after(mine('note_plain'), { op: 'delete', table: 'note_plain', where: { eq: ['note_plain.id', 'b'] } })).asked).toBe(0);
  });

  it('my own row inserted, changed or deleted is', async () => {
    expect(await after(mine('note_plain'), insertInto('note_plain', 'ada'))).toMatchObject({ asked: 1, told: [{ id: 'a' }, { id: 'new' }] });
    expect(await after(mine('note_plain'), updateIn('note_plain', { eq: ['note_plain.person', me] }), { scope: { me: 'ada' } })).toMatchObject({ asked: 1, told: [{ body: 'new' }] });
    expect(await after(mine('note_plain'), { op: 'delete', table: 'note_plain', where: { eq: ['note_plain.person', 'ada'] } })).toEqual({ asked: 1, told: [] });
  });

  it('a row rule counts as a condition of the read, and of the write', async () => {
    const own: ScopePolicy = { default: 'deny', entities: { note_plain: { read: [{ match: 'person', to: 'me' }], write: [{ match: 'person', to: 'me' }] } } };
    const read: Read = { from: ['note_plain'], policy: own };
    const write = updateIn('note_plain', { eq: ['note_plain.id', { $context: 'id' }] });
    expect((await after(read, write, { policy: own, context: { id: 'b' } })).asked).toBe(0);
    expect((await after(read, write, { policy: own, context: { id: 'a' }, scope: { me: 'ada' } })).asked).toBe(1);
  });
});

describe('what the row was before', () => {
  it('a row moved away from a read is asked for, unless the write says it was never there', async () => {
    const away = { person: 'ben' };
    expect(await after(mine('note_plain'), updateIn('note_plain', { eq: ['note_plain.id', 'a'] }, away))).toEqual({ asked: 1, told: [] });
    expect((await after(mine('note_plain'), updateIn('note_plain', { eq: ['note_plain.person', 'ben'] }, away))).asked).toBe(0);
    expect((await after(mine('note_plain'), updateIn('note_plain', { or: [{ eq: ['note_plain.person', 'ben'] }, { eq: ['note_plain.person', 'ada'] }] }, away))).asked).toBe(1);
  });

  it('an insert that updates where the row is there: known only for the columns it conflicts on', async () => {
    const onKey: Read = { from: ['seen'], fields: ['seen.person', 'seen.n'], filter: { eq: ['seen.person', me] } };
    const onKind: Read = { from: ['seen'], fields: ['seen.person', 'seen.kind'], filter: { eq: ['seen.kind', 'k'] } };
    const upsert = (set: Record<string, unknown>): MutationDefinition =>
      ({ op: 'insert', table: 'seen', values: { person: me, kind: 'other', n: 2 }, onConflict: { target: ['person'], set } }) as MutationDefinition;
    expect((await after(onKey, upsert({ n: 2 }))).asked).toBe(0);
    expect((await after(onKey, upsert({ n: 2, person: me }))).asked).toBe(0);
    expect((await after(onKey, upsert({ n: 2, person: 'cleo' }))).asked).toBe(1);
    expect((await after(onKey, upsert({ n: 2 }), { scope: { me: 'ada' } })).asked).toBe(1);
    expect(await after(onKind, upsert({ kind: 'other' }))).toMatchObject({ asked: 1, told: [{ person: 'ada' }] });
  });

  it('many rows in one insert: one of mine among them is enough', async () => {
    const each: MutationDefinition = { op: 'insertEach', table: 'note_plain', items: { $context: 'items' }, values: { id: { $item: 'id' }, person: { $item: 'person' } } };
    const items = [{ id: 'n1', person: 'ben' }, { id: 'n2', person: 'cleo' }];
    expect((await after(mine('note_plain'), each, { context: { items } })).asked).toBe(0);
    expect((await after(mine('note_plain'), each, { context: { items: [...items, { id: 'n3', person: 'ada' }] } })).asked).toBe(1);
  });
});

describe('every place a read uses the table', () => {
  const people: Read = { from: ['people'], fields: ['people.name'] };
  const mineInside: Filter = { exists: { from: ['posts'], filter: { and: [{ eq: ['posts.person', 'people.id'] }, { eq: ['posts.person', me] }] } } };
  const anyInside: Filter = { exists: { from: ['posts'], filter: { eq: ['posts.person', 'people.id'] } } };
  const post: MutationDefinition = { op: 'insert', table: 'posts', values: { id: 'new', person: me } };

  it('an exists has conditions of its own, and one without any is always asked', async () => {
    expect((await after({ ...people, filter: mineInside }, post)).asked).toBe(0);
    expect((await after({ ...people, filter: mineInside }, post, { scope: { me: 'ada' } })).asked).toBe(1);
    expect((await after({ ...people, filter: anyInside }, post)).asked).toBe(1);
    expect((await after({ ...mine('posts'), filter: { and: [{ eq: ['posts.person', me] }, anyInside] }, from: ['posts', 'people'] }, post)).asked).toBe(1);
  });

  it('a condition on one table of a join says nothing about the other', async () => {
    const joined: Read = { from: ['posts', 'people'], fields: ['posts.id', 'people.name'], filter: { eq: ['posts.person', me] } };
    expect((await after(joined, post)).asked).toBe(0);
    expect((await after(joined, updateIn('people', { eq: ['people.id', 'ben'] }, { name: 'Benno' }))).asked).toBe(1);
  });

  it('a row rule on the side a left join adds keeps out rows of that side only', async () => {
    const own: ScopePolicy = { default: 'allow', entities: { people: { read: [{ match: 'id', to: 'me' }] } } };
    const joined: Read = { from: ['posts', 'people'], fields: ['posts.id', 'people.name'], policy: own };
    const rename = (id: string): MutationDefinition => updateIn('people', { eq: ['people.id', id] }, { name: 'new' });
    expect((await after(joined, rename('ben'))).asked).toBe(0);
    expect(await after(joined, rename('ada'))).toMatchObject({ asked: 1, told: [{ id: 'pa', name: 'new' }, { id: 'pb', name: null }] });
    expect((await after(joined, post)).asked).toBe(1);
  });

  it('a subquery has conditions of its own', async () => {
    const of = (filter: Filter): Read => ({ from: [{ as: 'own', query: { from: ['posts'], fields: ['posts.id'], filter } }] as never, fields: ['own.id'] });
    expect((await after(of({ eq: ['posts.person', me] }), post)).asked).toBe(0);
    expect((await after(of({ neq: ['posts.person', me] }), post)).asked).toBe(1);
  });

  it('a condition that is only one of several ways in is none', async () => {
    const either: Read = { from: ['note_plain'], filter: { or: [{ eq: ['note_plain.person', me] }, { eq: ['note_plain.body', 'new'] }] } };
    expect(await after(either, insertInto('note_plain', 'ben'))).toMatchObject({ asked: 1, told: [{ id: 'a' }, { id: 'new' }] });
    expect((await after({ from: ['note_plain'], filter: { not: { eq: ['note_plain.person', me] } } }, insertInto('note_plain', 'ben'))).asked).toBe(1);
  });

  it('a view is asked again by every write to the tables under it', async () => {
    expect((await after(mine('posts_read'), post)).asked).toBe(1);
  });
});

describe('a write that changes rows it does not name asks every read of its tables', () => {
  it('a delete or an update a foreign key passes on', async () => {
    const posts: Read = { from: ['posts'], fields: ['posts.id'], filter: { eq: ['posts.person', 'ben'] } };
    const coded: Read = { from: ['posts'], fields: ['posts.id'], filter: { eq: ['posts.code', 'y'] } };
    expect(await after(posts, { op: 'delete', table: 'people', where: { eq: ['people.id', 'ben'] } })).toEqual({ asked: 1, told: [] });
    const both: MutationDefinition = [{ op: 'update', table: 'codes', set: { code: 'z' }, where: { eq: ['codes.code', 'y'] } }, { op: 'update', table: 'posts', set: { body: 'new' }, where: { eq: ['posts.code', 'x'] } }];
    expect(await after(coded, both)).toEqual({ asked: 1, told: [] });
  });

  it('a delete of a row whose references refuse it changes nothing else', async () => {
    const coded: Read = { from: ['codes', 'posts'], fields: ['posts.id'], filter: { and: [{ eq: ['codes.code', 'x'] }, { eq: ['posts.code', 'x'] }] } };
    expect((await after(coded, { op: 'delete', table: 'codes', where: { eq: ['codes.code', 'free'] } })).asked).toBe(0);
  });

  it.each([
    ['note_fills', 0, 'only fills the row'],
    ['note_onlysays', 0, 'only names a write in a comment and a text'],
    ['note_logs', 1, 'changes other rows'],
    ['note_calls', 1, 'calls a function of the app'],
    ['note_quoted', 1, 'calls a function by its quoted name'],
    ['note_umlaut', 1, 'calls a function whose name is not ASCII'],
    ['note_named', 1, 'writes after a name with an apostrophe in it'],
    ['note_ends', 1, 'writes after a comment a carriage return ends'],
    ['note_does', 1, 'writes in a block of its own'],
    ['note_looks', 1, 'reads a view that calls a function of the app'],
  ])('a trigger of %s: asked %i times, for it %s', async (table, asked) => {
    const { told, ...rest } = await after(mine(table), insertInto(table, 'ben'));
    expect(rest).toEqual({ asked });
    expect(told).toEqual(asked === 0 ? undefined : [{ id: 'a', body: 'touched' }]);
  });

  it('a trigger in a language that cannot be read is taken to change other rows, for its own operation only', async () => {
    expect((await after(mine('note_sql'), updateIn('note_sql', { eq: ['note_sql.person', me] }))).asked).toBe(1);
    expect((await after(mine('note_sql'), insertInto('note_sql', 'ben'))).asked).toBe(0);
  });

  it('one such write asks for the whole batch', async () => {
    const batch: MutationDefinition = [insertInto('note_plain', 'ben') as never, insertInto('note_logs', 'ben') as never];
    expect((await after(mine('note_plain'), batch)).asked).toBe(1);
    expect((await after(mine('note_plain'), [insertInto('note_plain', 'ben') as never, insertInto('note_fills', 'ben') as never])).asked).toBe(0);
  });

  it('a conflict on a table whose trigger moves the row out of a read: the read is asked', async () => {
    const upsert: MutationDefinition = { op: 'insert', table: 'note_moves', values: { id: 'a', person: 'ben' }, onConflict: { target: ['id'], set: { body: 'new' } } };
    expect(await after(mine('note_moves'), upsert)).toEqual({ asked: 1, told: [] });
  });

  it.each(['note_plain', 'note_fills', 'note_onlysays', 'note_moves'])('a conflict on a column no trigger of %s changes is known by it', async (table) => {
    const byId: Read = { from: [table], filter: { eq: [`${table}.id`, 'a'] } };
    const upsert = (id: string, set: Record<string, string>): MutationDefinition => ({ op: 'insert', table, values: { id, body: 'new' }, onConflict: { target: ['id'], set } });
    for (const set of [{ body: 'new' }, { id: 'b', body: 'new' }] as Record<string, string>[]) expect((await after(byId, upsert('b', set))).asked).toBe(0);
    expect(await after(byId, upsert('a', { body: 'new' }))).toEqual({ asked: 1, told: [{ id: 'a', body: 'new' }] });
  });

  it.each([
    ['note_lowers', 'names the column'],
    ['note_takes', 'takes a whole row'],
    ['note_swaps', 'gives back another row'],
    ['note_into', 'reads one into it, beside a number'],
  ])('a conflict on a column the trigger of %s may have changed is not: it %s', async (table) => {
    const byId: Read = { from: [table], filter: { eq: [`${table}.id`, 'a'] } };
    const upsert: MutationDefinition = { op: 'insert', table, values: { id: 'A' }, onConflict: { target: ['id'], set: { id: 'A' } } };
    expect(await after(byId, upsert)).toEqual({ asked: 1, told: [] });
  });
});

describe('a conflict on a column the write does not give, or that is compared another way', () => {
  it.each([
    ['mails', 'low', { id: 'new', email: 'ADA' }, { email: 'new' }],
    ['spelled', 'email', { id: 'new', email: 'ADA' }, { email: 'ADA' }],
  ])('%s: the row before is not known', async (table, target, values, set) => {
    const byName: Read = { from: [table], fields: [`${table}.id`], filter: { eq: [`${table}.${target}`, 'ada'] } };
    expect((await after(byName, { op: 'insert', table, values, onConflict: { target: [target], set } })).asked).toBe(1);
  });
});

describe('values are told apart only where the database would', () => {
  const by = (filter: Filter, scope?: Record<string, unknown>): Read => ({ from: ['posts'], fields: ['posts.id'], filter, ...(scope === undefined ? {} : { scope }) });
  const change = updateIn('posts', { and: [{ eq: ['posts.id', 'pb'] }, { eq: ['posts.owner', B] }, { eq: ['posts.place', 2] }, { eq: ['posts.open', false] }] });

  it('uuid, integer and boolean', async () => {
    expect((await after(by({ eq: ['posts.owner', { $scope: 'owner' }] }, { owner: A.toUpperCase() }), change)).asked).toBe(0);
    expect((await after(by({ eq: ['posts.owner', { $scope: 'owner' }] }, { owner: B.toUpperCase() }), change)).asked).toBe(1);
    expect((await after(by({ eq: ['posts.place', 1] }), change)).asked).toBe(0);
    expect((await after(by({ eq: ['posts.place', { $scope: 'place' }] }, { place: '2' }), change)).asked).toBe(1);
    expect((await after(by({ eq: ['posts.open', true] }), change)).asked).toBe(0);
    expect((await after(by({ eq: ['posts.open', false] }), change)).asked).toBe(1);
  });

  it('no other type, no text of a collation that takes two spellings for one, and no list', async () => {
    const insert: MutationDefinition = { op: 'insert', table: 'posts', values: { id: 'new', person: 'ben', big: 3, word: 'c' } };
    expect((await after(by({ eq: ['posts.big', 1] }), insert)).asked).toBe(1);
    expect((await after(by({ eq: ['posts.word', 'a'] }), insert)).asked).toBe(1);
    expect((await after(by({ in: ['posts.person', ['ada']] }), insert)).asked).toBe(1);
    const nick: Read = { from: ['nicks'], fields: ['nicks.id'], filter: { eq: ['nicks.nick', 'ADA'] } };
    expect((await after(nick, { op: 'insert', table: 'nicks', values: { id: 'nc', nick: 'ben' } })).asked).toBe(1);
  });

  it('a row with nothing in the column is nobody’s', async () => {
    expect((await after(by({ eq: ['posts.person', me] }), { op: 'insert', table: 'posts', values: { id: 'new' } })).asked).toBe(0);
  });
});

describe('where too little is known, every read of the table is asked again', () => {
  it('a host that names the tables it wrote', async () => {
    await after(mine('note_plain'), insertInto('note_plain', 'ben'));
    engine?.invalidate(['note_plain']);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(reads).toBe(1);
  });

  it('an adapter that does not say what a write does besides', async () => {
    const silent: DatabaseAdapter = { ...inner, introspect: async (options) => ({ ...(await inner.introspect(options)), effects: undefined }) };
    expect((await after(mine('note_plain'), insertInto('note_plain', 'ben'), {}, silent)).asked).toBe(1);
  });
});
