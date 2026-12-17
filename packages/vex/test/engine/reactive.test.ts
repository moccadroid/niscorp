import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createPglitePool } from '../../src/adapters/pglite/index.js';
import { createPostgresAdapter } from '../../src/adapters/postgres/index.js';
import { createMemoryCache } from '../../src/cache/memory.js';
import { seedCache } from '../../src/cache/seed.js';
import { createQueryEngine } from '../../src/engine/runtime.js';
import { tablesChangedBy } from '../../src/engine/affects.js';
import { handleQuery } from '../../src/handler.js';
import type { QueryEngine } from '../../src/types.js';
import type { DatabaseAdapter } from '../../src/adapters/adapter.types.js';
import type { ScopePolicy } from '../../src/scope/scope.types.js';
import type { QueryResponse } from '../../src/schemas/request.schema.js';
import type { SeedEntry, SeedMutation } from '../../src/cache/seed.js';
import { freshDatabase } from '../fresh-database';

const DDL = `
  CREATE TABLE houses (id TEXT PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE members (
    id       TEXT PRIMARY KEY,
    name     TEXT NOT NULL,
    house_id TEXT REFERENCES houses (id) ON DELETE CASCADE
  );
  INSERT INTO houses VALUES ('h1', 'Ember'), ('h2', 'Tide');
  INSERT INTO members VALUES ('m1', 'Ada', NULL), ('m2', 'Ben', NULL), ('m3', 'Cy', 'h2');
`;

const ENTRIES: (SeedEntry | SeedMutation)[] = [
  {
    fingerprint: 'members/roster',
    refresh: 'reactive',
    shape: [{ name: '', house: '' }],
    dsl: { from: ['members'], fields: ['members.name', { field: 'members.house_id', as: 'house' }], sort: [{ field: 'members.id', dir: 'asc' }] },
    mapping: {
      $map: {
        over: { $ref: '$.result' },
        as: 'row',
        body: {
          name: { $get: { from: { $var: 'row' }, path: ['name'] } },
          house: { $coalesce: [{ $get: { from: { $var: 'row' }, path: ['house'] } }, { $ref: '$.scope.unsorted' }] },
        },
      },
    },
  },
  {
    fingerprint: 'members/mine',
    refresh: 'reactive',
    shape: { house: '' },
    dsl: { from: ['members'], fields: [{ field: 'members.house_id', as: 'house' }], filter: { eq: ['members.id', { $scope: 'userId' }] } },
  },
  {
    fingerprint: 'members/snapshot',
    shape: [{ name: '' }],
    dsl: { from: ['members'], fields: ['members.name'], sort: [{ field: 'members.id', dir: 'asc' }] },
  },
  {
    fingerprint: 'members/sort',
    mutation: { op: 'update', table: 'members', set: { house_id: { $context: 'house' } }, where: { eq: ['members.id', { $context: 'member' }] } },
  },
  {
    fingerprint: 'houses/remove',
    mutation: { op: 'delete', table: 'houses', where: { eq: ['houses.id', { $context: 'house' }] } },
  },
];

const policy: ScopePolicy = { default: 'allow', entities: {} };

type World = { engine: QueryEngine; db: PGlite; queries: () => number };

const makeWorld = async (ddl = DDL, entries = ENTRIES): Promise<World> => {
  const db = freshDatabase();
  await db.exec(ddl);
  const pool = createPglitePool(db);
  const inner = createPostgresAdapter({ pool });
  let queries = 0;
  const adapter: DatabaseAdapter = { ...inner, execute: (query, params) => { queries += 1; return inner.execute(query, params); } };
  const cache = createMemoryCache();
  await seedCache(cache, entries);
  const engine = createQueryEngine({ adapter, cache, rows: { debounceMs: 1 } });
  await engine.introspect();
  return { engine, db, queries: () => queries };
};

const config = (world: World) => ({ engine: world.engine, locked: true, scopePolicy: policy, mutations: { client: world.db, policy } });

const follow = async (world: World, fingerprint: string, scope: Record<string, unknown>, signal: AbortSignal) => {
  const changes: unknown[] = [];
  const res = await handleQuery(config(world), { fingerprint, context: {} }, scope, {
    signal,
    onChange: (response: QueryResponse) => changes.push(response.result),
  });
  expect(res.status).toBe(200);
  const body = res.body as QueryResponse;
  return { result: body.result, changes };
};

const write = async (world: World, fingerprint: string, context: Record<string, unknown>) => {
  const res = await handleQuery(config(world), { fingerprint, context }, { userId: 'speaker' });
  expect(res.status).toBe(200);
};

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

let world: World;
let controller = new AbortController();

beforeEach(async () => {
  world = await makeWorld();
  controller = new AbortController();
});

afterEach(() => {
  controller.abort();
  world.engine.rows.stop();
});

describe('reactive reads', () => {
  it('everybody who would get the same rows shares one query — and gets their own words', async () => {
    const english = await follow(world, 'members/roster', { userId: 'm1', unsorted: 'unsorted' }, controller.signal);
    const german = await follow(world, 'members/roster', { userId: 'm2', unsorted: 'ungeordnet' }, controller.signal);
    expect(world.queries()).toBe(1);
    expect(english.result).toEqual([{ name: 'Ada', house: 'unsorted' }, { name: 'Ben', house: 'unsorted' }, { name: 'Cy', house: 'h2' }]);
    expect(german.result).toEqual([{ name: 'Ada', house: 'ungeordnet' }, { name: 'Ben', house: 'ungeordnet' }, { name: 'Cy', house: 'h2' }]);
    expect(world.engine.rows.stats()).toMatchObject({ follows: 1, followers: 2 });
  });

  it('a write reaches every follower of what it changed, once, in their own words', async () => {
    const english = await follow(world, 'members/roster', { userId: 'm1', unsorted: 'unsorted' }, controller.signal);
    const german = await follow(world, 'members/roster', { userId: 'm2', unsorted: 'ungeordnet' }, controller.signal);
    await write(world, 'members/sort', { member: 'm1', house: 'h1' });
    await settle();
    expect(english.changes).toEqual([[{ name: 'Ada', house: 'h1' }, { name: 'Ben', house: 'unsorted' }, { name: 'Cy', house: 'h2' }]]);
    expect(german.changes).toEqual([[{ name: 'Ada', house: 'h1' }, { name: 'Ben', house: 'ungeordnet' }, { name: 'Cy', house: 'h2' }]]);
    // One query to answer, one to refetch — not one per follower.
    expect(world.queries()).toBe(2);
  });

  it('a follower whose own answer did not change hears nothing', async () => {
    const ada = await follow(world, 'members/mine', { userId: 'm1' }, controller.signal);
    const ben = await follow(world, 'members/mine', { userId: 'm2' }, controller.signal);
    expect(world.queries()).toBe(2);
    await write(world, 'members/sort', { member: 'm1', house: 'h1' });
    await settle();
    expect(ada.changes).toEqual([{ house: 'h1' }]);
    expect(ben.changes).toEqual([]);
  });

  it('a burst of writes is one refetch', async () => {
    const roster = await follow(world, 'members/roster', { userId: 'm1', unsorted: '-' }, controller.signal);
    await write(world, 'members/sort', { member: 'm1', house: 'h1' });
    await write(world, 'members/sort', { member: 'm2', house: 'h1' });
    await write(world, 'members/sort', { member: 'm3', house: 'h1' });
    await settle();
    expect(roster.changes).toHaveLength(1);
    expect(roster.changes[0]).toEqual([{ name: 'Ada', house: 'h1' }, { name: 'Ben', house: 'h1' }, { name: 'Cy', house: 'h1' }]);
  });

  it('a delete reaches the reads of the tables it cascades into', async () => {
    const roster = await follow(world, 'members/roster', { userId: 'm1', unsorted: '-' }, controller.signal);
    await write(world, 'houses/remove', { house: 'h2' });
    await settle();
    expect(roster.changes).toEqual([[{ name: 'Ada', house: '-' }, { name: 'Ben', house: '-' }]]);
  });

  it('aborting ends the follow', async () => {
    const own = new AbortController();
    const roster = await follow(world, 'members/roster', { userId: 'm1', unsorted: '-' }, own.signal);
    own.abort();
    expect(world.engine.rows.stats()).toMatchObject({ follows: 0 });
    await write(world, 'members/sort', { member: 'm1', house: 'h1' });
    await settle();
    expect(roster.changes).toEqual([]);
  });

  it('a snapshot read answers once, is never followed, and is not cached', async () => {
    const snapshot = await follow(world, 'members/snapshot', { userId: 'm1' }, controller.signal);
    await follow(world, 'members/snapshot', { userId: 'm1' }, controller.signal);
    expect(world.queries()).toBe(2);
    expect(world.engine.rows.stats()).toMatchObject({ follows: 0, entries: 0 });
    await write(world, 'members/sort', { member: 'm1', house: 'h1' });
    await settle();
    expect(snapshot.changes).toEqual([]);
  });
});

describe('tablesChangedBy', () => {
  it('names the written tables, plus what a delete cascades into, and nothing a write left untouched', async () => {
    const schema = world.engine.getSchema();
    expect(tablesChangedBy([{ table: 'members', op: 'update', rows: [{}] }], schema)).toEqual(['members']);
    expect(tablesChangedBy([{ table: 'houses', op: 'delete', rows: [{}] }], schema).sort()).toEqual(['houses', 'members']);
    expect(tablesChangedBy([{ table: 'houses', op: 'delete', rows: [] }], schema)).toEqual([]);
  });
});

describe('a trigger’s writes', () => {
  const TALLIED = `
    CREATE TABLE polls (id TEXT PRIMARY KEY, votes INT NOT NULL DEFAULT 0);
    CREATE TABLE vote_options (id TEXT PRIMARY KEY, poll_id TEXT NOT NULL, votes INT NOT NULL DEFAULT 0);
    CREATE TABLE votes (id TEXT PRIMARY KEY, option_id TEXT NOT NULL);
    CREATE TABLE notes (id TEXT PRIMARY KEY);
    INSERT INTO polls VALUES ('p1', 0);
    INSERT INTO vote_options VALUES ('o1', 'p1', 0);
    CREATE FUNCTION votes_tallied() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      -- one more for the option
      UPDATE vote_options SET votes = votes + 1 WHERE id = NEW.option_id;
      RETURN NULL;
    END $$;
    CREATE TRIGGER votes_tallied AFTER INSERT ON votes FOR EACH ROW EXECUTE FUNCTION votes_tallied();
    CREATE FUNCTION options_tallied() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE public.polls SET votes = votes + 1 WHERE id = NEW.poll_id;
      RETURN NULL;
    END $$;
    CREATE TRIGGER options_tallied AFTER UPDATE ON vote_options FOR EACH ROW EXECUTE FUNCTION options_tallied();
    CREATE FUNCTION notes_unread() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      EXECUTE 'UPDATE ' || 'polls SET votes = 0';
      RETURN NULL;
    END $$;
    CREATE TRIGGER notes_unread AFTER DELETE ON notes FOR EACH ROW EXECUTE FUNCTION notes_unread();
  `;
  const TALLY: (SeedEntry | SeedMutation)[] = [
    { fingerprint: 'options/tally', refresh: 'reactive', shape: [{ id: '', votes: 0 }], dsl: { from: ['vote_options'], fields: ['vote_options.id', 'vote_options.votes'], sort: [{ field: 'vote_options.id', dir: 'asc' }] } },
    { fingerprint: 'votes/cast', mutation: { op: 'insert', table: 'votes', values: { id: { $context: 'id' }, option_id: { $context: 'option' } } } },
  ];

  it('a write whose trigger updates another table reaches the reads of that table, with no re-check', async () => {
    controller.abort();
    world.engine.rows.stop();
    world = await makeWorld(TALLIED, TALLY);
    controller = new AbortController();
    const tally = await follow(world, 'options/tally', { userId: 'm1' }, controller.signal);
    expect(tally.result).toEqual([{ id: 'o1', votes: 0 }]);
    await write(world, 'votes/cast', { id: 'v1', option: 'o1' });
    await settle();
    expect(tally.changes).toEqual([[{ id: 'o1', votes: 1 }]]);
  });

  it('tablesChangedBy follows a trigger’s writes on through the next table’s triggers, and a body it cannot read writes every table', async () => {
    controller.abort();
    world.engine.rows.stop();
    world = await makeWorld(TALLIED, TALLY);
    controller = new AbortController();
    const schema = world.engine.getSchema();
    expect(tablesChangedBy([{ table: 'votes', op: 'insert', rows: [{}] }], schema).sort()).toEqual(['polls', 'vote_options', 'votes']);
    expect(tablesChangedBy([{ table: 'votes', op: 'delete', rows: [{}] }], schema)).toEqual(['votes']);
    expect(tablesChangedBy([{ table: 'notes', op: 'delete', rows: [{}] }], schema).sort()).toEqual(['notes', 'polls', 'vote_options', 'votes']);
  });

  it('a write to an inheritance child reaches the followers of its parent at once', async () => {
    controller.abort();
    world.engine.rows.stop();
    world = await makeWorld(
      `CREATE TABLE people (id TEXT PRIMARY KEY); CREATE TABLE kids () INHERITS (people); INSERT INTO people VALUES ('p1');`,
      [
        { fingerprint: 'people/all', refresh: 'reactive', shape: [{ id: '' }], dsl: { from: ['people'], fields: ['people.id'], sort: [{ field: 'people.id', dir: 'asc' }] } },
        { fingerprint: 'kids/add', mutation: { op: 'insert', table: 'kids', values: { id: { $context: 'id' } } } },
      ],
    );
    controller = new AbortController();
    const everybody = await follow(world, 'people/all', { userId: 'm1' }, controller.signal);
    await write(world, 'kids/add', { id: 'k1' });
    await settle();
    expect(everybody.changes).toEqual([[{ id: 'k1' }, { id: 'p1' }]]);
  });

  it('tablesChangedBy follows an upsert’s update triggers, an update’s cascades, a partition’s parent and a rule, and takes a write it cannot place for every table', async () => {
    const PASSED_ON = `
      CREATE TABLE teams (code TEXT PRIMARY KEY);
      CREATE TABLE players (id TEXT PRIMARY KEY, team_code TEXT REFERENCES teams (code) ON UPDATE CASCADE);
      CREATE TABLE badges (id TEXT PRIMARY KEY, team_code TEXT REFERENCES teams (code));
      CREATE TABLE clubs (code TEXT PRIMARY KEY);
      CREATE TABLE fans (id TEXT PRIMARY KEY, club_code TEXT REFERENCES clubs (code));
      CREATE TABLE tallies (id TEXT PRIMARY KEY, n INT NOT NULL DEFAULT 0);
      CREATE TABLE counted (id TEXT PRIMARY KEY);
      CREATE FUNCTION counted_tallied() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM 1 FROM tallies WHERE id = NEW.id FOR UPDATE;
        INSERT INTO tallies VALUES (NEW.id, 1) ON CONFLICT (id) DO UPDATE SET n = tallies.n + 1;
        RETURN NULL;
      END $$;
      CREATE TRIGGER counted_tallied AFTER UPDATE ON counted FOR EACH ROW EXECUTE FUNCTION counted_tallied();
      CREATE TABLE events (id INT, at DATE NOT NULL) PARTITION BY RANGE (at);
      CREATE TABLE events_2026 PARTITION OF events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
      CREATE FUNCTION events_counted() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE tallies SET n = n + 1; RETURN NULL; END $$;
      CREATE TRIGGER events_counted AFTER INSERT ON events_2026 FOR EACH ROW EXECUTE FUNCTION events_counted();
      CREATE TABLE logged (id TEXT PRIMARY KEY);
      CREATE RULE logged_also AS ON INSERT TO logged DO ALSO INSERT INTO tallies VALUES (NEW.id, 0);
      CREATE TABLE emptied (id TEXT PRIMARY KEY);
      CREATE FUNCTION emptied_all() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN TRUNCATE tallies, counted; RETURN NULL; END $$;
      CREATE TRIGGER emptied_all AFTER DELETE ON emptied FOR EACH ROW EXECUTE FUNCTION emptied_all();
      CREATE SCHEMA audit;
      CREATE TABLE audit.log (id TEXT);
      CREATE TABLE audited (id TEXT PRIMARY KEY);
      CREATE FUNCTION audited_logged() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO audit.log VALUES (NEW.id); RETURN NULL; END $$;
      CREATE TRIGGER audited_logged AFTER INSERT ON audited FOR EACH ROW EXECUTE FUNCTION audited_logged();
    `;
    controller.abort();
    world.engine.rows.stop();
    world = await makeWorld(PASSED_ON, []);
    controller = new AbortController();
    const schema = world.engine.getSchema();
    const changed = (table: string, op: 'insert' | 'update' | 'delete') => tablesChangedBy([{ table, op, rows: [{}] }], schema).sort();
    const everyTable = [...new Set((schema?.entities ?? []).filter((entity) => entity.view === undefined).map((entity) => entity.name))].sort();
    expect(changed('counted', 'insert')).toEqual(['counted', 'tallies']);
    expect(changed('counted', 'update')).toEqual(['counted', 'tallies']);
    expect(changed('teams', 'update')).toEqual(['badges', 'players', 'teams']);
    expect(changed('clubs', 'update')).toEqual(['clubs']);
    expect(changed('events_2026', 'insert')).toEqual(['events', 'events_2026', 'tallies']);
    expect(changed('events', 'insert')).toEqual(['events', 'events_2026', 'tallies']);
    expect(changed('logged', 'insert')).toEqual(everyTable);
    expect(changed('emptied', 'delete')).toEqual(everyTable);
    expect(changed('audited', 'insert')).toEqual(everyTable);
  });
});
