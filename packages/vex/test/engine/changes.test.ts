import { describe, it, expect, afterEach, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createPglitePool } from '../../src/adapters/pglite/index.js';
import { createPostgresAdapter, installChangeTriggers } from '../../src/adapters/postgres/index.js';
import type { Change, ChangeSource } from '../../src/adapters/postgres/index.js';
import { createMemoryCache } from '../../src/cache/memory.js';
import { seedCache } from '../../src/cache/seed.js';
import type { SeedEntry, SeedMutation } from '../../src/cache/seed.js';
import { createQueryEngine } from '../../src/engine/runtime.js';
import { createChangeFeed } from '../../src/engine/changes.js';
import { handleQuery } from '../../src/handler.js';
import type { QueryEngine } from '../../src/types.js';
import type { DatabaseAdapter } from '../../src/adapters/adapter.types.js';
import type { ScopePolicy } from '../../src/scope/scope.types.js';
import type { QueryResponse } from '../../src/schemas/request.schema.js';
import type { PgPool } from '../../src/adapters/postgres/introspect.js';
import { freshDatabase } from '../fresh-database';

// No minute passes in these tests: what reaches a followed read is what the database told, or what was counted.
const policy: ScopePolicy = { default: 'allow', entities: {} };

const reading = (fingerprint: string, table: string, fields: string[]): SeedEntry => ({
  fingerprint,
  refresh: 'reactive',
  dsl: { from: [table], fields: fields.map((field) => `${table}.${field}`), sort: [{ field: `${table}.${fields[0] ?? 'id'}`, dir: 'asc' }] },
});

type World = { db: PGlite; pool: PgPool; engine: QueryEngine; fetches: () => number; warned: string[] };

const engines: QueryEngine[] = [];
const controller = { current: new AbortController() };

afterEach(async () => {
  controller.current.abort();
  controller.current = new AbortController();
  await Promise.all(engines.splice(0).map((engine) => engine.rows.stop()));
  vi.restoreAllMocks();
});

const makeWorld = async (
  ddl: string,
  entries: (SeedEntry | SeedMutation)[],
  {
    told = true,
    db = freshDatabase(),
    source,
    entities,
    ttlMs,
  }: { told?: boolean; db?: PGlite; source?: (inner: ChangeSource) => ChangeSource | undefined; entities?: string[]; ttlMs?: number } = {},
): Promise<World> => {
  if (ddl !== '') await db.exec(ddl);
  const pool = createPglitePool(db);
  if (told) await installChangeTriggers(pool);
  const { changes: innerChanges, ...inner } = createPostgresAdapter({ pool });
  const changes = source === undefined || innerChanges === undefined ? innerChanges : source(innerChanges);
  let fetches = 0;
  const adapter: DatabaseAdapter = {
    ...inner,
    execute: (query, params) => {
      fetches += 1;
      return inner.execute(query, params);
    },
    ...(changes !== undefined ? { changes } : {}),
  };
  const cache = createMemoryCache();
  await seedCache(cache, entries);
  const warned: string[] = [];
  vi.spyOn(console, 'warn').mockImplementation((message: string) => void warned.push(message));
  const engine = createQueryEngine({
    adapter,
    cache,
    rows: { debounceMs: 1, changes: { everyMs: 50, probeMs: 0, answerMs: 300 }, ...(ttlMs !== undefined ? { ttlMs } : {}) },
    ...(entities !== undefined ? { config: { entities } } : {}),
  });
  engines.push(engine);
  await engine.introspect();
  return { db, pool, engine, fetches: () => fetches, warned };
};

const follow = async (world: World, fingerprint: string): Promise<{ result: unknown; changes: unknown[] }> => {
  const changes: unknown[] = [];
  const res = await handleQuery({ engine: world.engine, locked: true, scopePolicy: policy }, { fingerprint, context: {} }, { userId: 'u' }, {
    signal: controller.current.signal,
    onChange: (response: QueryResponse) => changes.push(response.result),
  });
  expect(res.status).toBe(200);
  return { result: (res.body as QueryResponse).result, changes };
};

const write = async (world: World, fingerprint: string, context: Record<string, unknown>): Promise<void> => {
  const res = await handleQuery({ engine: world.engine, locked: true, scopePolicy: policy, mutations: { client: world.db, policy } }, { fingerprint, context }, { userId: 'u' });
  expect(res.status).toBe(200);
};

const shows = async (changes: unknown[], expected: unknown): Promise<void> => {
  await vi.waitFor(() => expect(changes.at(-1)).toEqual(expected), { timeout: 3_000, interval: 10 });
};

const COUNTED = `
  CREATE TABLE coupons (id TEXT PRIMARY KEY, used INT NOT NULL DEFAULT 0);
  CREATE TABLE coupon_uses (id TEXT PRIMARY KEY, coupon TEXT NOT NULL REFERENCES coupons (id));
  CREATE FUNCTION count_use() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE coupons SET used = used + 1 WHERE id = NEW.coupon; RETURN NULL; END $$;
  CREATE TRIGGER count_use AFTER INSERT ON coupon_uses FOR EACH ROW EXECUTE FUNCTION count_use();
  INSERT INTO coupons VALUES ('c1', 0);
`;
const COUPONS = reading('coupons/all', 'coupons', ['id', 'used']);
const USE_COUPON: SeedMutation = { fingerprint: 'coupon-uses/add', mutation: { op: 'insert', table: 'coupon_uses', values: { id: { $context: 'id' }, coupon: { $context: 'coupon' } } } };

describe('the database tells which tables each commit wrote', () => {
  it('a write made outside vex reaches a followed read', async () => {
    const world = await makeWorld(COUNTED, [COUPONS]);
    const open = await follow(world, 'coupons/all');
    expect(open.result).toEqual([{ id: 'c1', used: 0 }]);
    await world.db.query(`UPDATE coupons SET used = 7`);
    await shows(open.changes, [{ id: 'c1', used: 7 }]);
  });

  it("a vex write whose trigger updates another table reaches that table's followed reads", async () => {
    const world = await makeWorld(COUNTED, [COUPONS, USE_COUPON]);
    const open = await follow(world, 'coupons/all');
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    await shows(open.changes, [{ id: 'c1', used: 1 }]);
  });

  it('a read straight after a vex write shows what its trigger wrote', async () => {
    const world = await makeWorld(COUNTED, [COUPONS, USE_COUPON]);
    await follow(world, 'coupons/all');
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    expect((await follow(world, 'coupons/all')).result).toEqual([{ id: 'c1', used: 1 }]);
  });

  it("…and the database's word on that write reads it no second time", async () => {
    const world = await makeWorld(COUNTED, [COUPONS, USE_COUPON]);
    const open = await follow(world, 'coupons/all');
    const before = world.fetches();
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    await shows(open.changes, [{ id: 'c1', used: 1 }]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(world.fetches() - before).toBe(1);
  });

  it("a read straight after a vex write shows what the trigger of its trigger wrote, and a trigger for another write adds nothing", async () => {
    const world = await makeWorld(
      `${COUNTED}
       CREATE TABLE coupon_log (id SERIAL PRIMARY KEY, coupon TEXT NOT NULL);
       CREATE TABLE coupon_archive (id TEXT PRIMARY KEY);
       CREATE FUNCTION log_coupon() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO coupon_log (coupon) VALUES (NEW.id); RETURN NULL; END $$;
       CREATE TRIGGER log_coupon AFTER UPDATE ON coupons FOR EACH ROW EXECUTE FUNCTION log_coupon();
       CREATE FUNCTION archive_coupon() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO coupon_archive VALUES (OLD.id); RETURN NULL; END $$;
       CREATE TRIGGER archive_coupon AFTER DELETE ON coupons FOR EACH ROW EXECUTE FUNCTION archive_coupon();`,
      [reading('coupon-log/all', 'coupon_log', ['coupon']), reading('coupon-archive/all', 'coupon_archive', ['id']), USE_COUPON],
    );
    await follow(world, 'coupon-log/all');
    const archive = await follow(world, 'coupon-archive/all');
    const before = world.fetches();
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    expect((await follow(world, 'coupon-log/all')).result).toEqual([{ coupon: 'c1' }]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect([world.fetches() - before, archive.changes]).toEqual([1, []]);
  });

  it('a read straight after a vex write shows what an upsert in its trigger wrote, and the trigger is not named as one vex cannot read', async () => {
    const world = await makeWorld(
      `CREATE TABLE coupon_counts (id TEXT PRIMARY KEY, n INT NOT NULL);
       CREATE TABLE coupon_uses (id TEXT PRIMARY KEY, coupon TEXT NOT NULL);
       CREATE FUNCTION count_use() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO coupon_counts VALUES (NEW.coupon, 1) ON CONFLICT (id) DO UPDATE SET n = coupon_counts.n + 1; RETURN NULL; END $$;
       CREATE TRIGGER count_use AFTER INSERT ON coupon_uses FOR EACH ROW EXECUTE FUNCTION count_use();
       INSERT INTO coupon_counts VALUES ('c1', 4);`,
      [reading('coupon-counts/all', 'coupon_counts', ['id', 'n']), USE_COUPON],
    );
    await follow(world, 'coupon-counts/all');
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    expect((await follow(world, 'coupon-counts/all')).result).toEqual([{ id: 'c1', n: 5 }]);
    expect(world.warned.filter((message) => /cannot read what a trigger/.test(message))).toEqual([]);
  });

  it.each([
    ['inserts', 'INSERT', `NEW.id`, ''],
    ['updates', 'UPDATE', `NEW.id`, `INSERT INTO coupon_totals VALUES ('c1', 1);`],
    ['deletes', 'DELETE', `OLD.id`, `INSERT INTO coupon_totals VALUES ('c1', 0);`],
  ])("a merge in a trigger may insert, update and delete: where it %s, the table's triggers for that are followed", async (_, fired, id, rows) => {
    const world = await makeWorld(
      `CREATE TABLE coupon_totals (id TEXT PRIMARY KEY, n INT NOT NULL);
       CREATE TABLE coupon_log (id SERIAL PRIMARY KEY, coupon TEXT NOT NULL);
       CREATE TABLE coupon_uses (id TEXT PRIMARY KEY, coupon TEXT NOT NULL);
       CREATE FUNCTION total_use() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
         MERGE INTO coupon_totals t USING (SELECT NEW.coupon AS id) s ON t.id = s.id
         WHEN MATCHED AND t.n > 0 THEN UPDATE SET n = t.n + 1 WHEN MATCHED THEN DELETE WHEN NOT MATCHED THEN INSERT VALUES (s.id, 1);
         RETURN NULL; END $$;
       CREATE TRIGGER total_use AFTER INSERT ON coupon_uses FOR EACH ROW EXECUTE FUNCTION total_use();
       CREATE FUNCTION log_total() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO coupon_log (coupon) VALUES (${id}); RETURN NULL; END $$;
       CREATE TRIGGER log_total AFTER ${fired} ON coupon_totals FOR EACH ROW EXECUTE FUNCTION log_total();
       ${rows}`,
      [reading('coupon-log/all', 'coupon_log', ['coupon']), USE_COUPON],
    );
    await follow(world, 'coupon-log/all');
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    expect((await follow(world, 'coupon-log/all')).result).toEqual([{ coupon: 'c1' }]);
  });

  it('a trigger vex cannot read beside one it can, on the same write, leaves the one it can read followed', async () => {
    const world = await makeWorld(
      `${COUNTED}
       CREATE FUNCTION audit_use() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN EXECUTE 'SELECT 1'; RETURN NULL; END $$;
       CREATE TRIGGER audit_use AFTER INSERT ON coupon_uses FOR EACH ROW EXECUTE FUNCTION audit_use();`,
      [COUPONS, USE_COUPON],
    );
    expect(world.warned.filter((message) => /cannot read what a trigger on coupon_uses writes/.test(message))).toHaveLength(1);
    await follow(world, 'coupons/all');
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    expect((await follow(world, 'coupons/all')).result).toEqual([{ id: 'c1', used: 1 }]);
  });

  it('a write that matched no row has nothing its triggers name read again', async () => {
    const world = await makeWorld(
      `${COUNTED}
       CREATE TRIGGER count_change AFTER UPDATE ON coupon_uses FOR EACH ROW EXECUTE FUNCTION count_use();`,
      [COUPONS, { fingerprint: 'coupon-uses/move', mutation: { op: 'update', table: 'coupon_uses', set: { coupon: { $context: 'coupon' } }, where: { eq: ['coupon_uses.id', { $context: 'id' }] } } }],
    );
    const open = await follow(world, 'coupons/all');
    const before = world.fetches();
    await write(world, 'coupon-uses/move', { id: 'none', coupon: 'c1' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect([world.fetches() - before, open.changes]).toEqual([0, []]);
  });

  it('a read of a partition straight after a vex write shows what its trigger wrote through the parent', async () => {
    const world = await makeWorld(
      `CREATE TABLE events (id TEXT NOT NULL, at DATE NOT NULL) PARTITION BY RANGE (at);
       CREATE TABLE events_now PARTITION OF events FOR VALUES FROM ('2000-01-01') TO ('2100-01-01');
       CREATE TABLE coupon_uses (id TEXT PRIMARY KEY, coupon TEXT NOT NULL);
       CREATE FUNCTION note_use() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO events VALUES (NEW.id, current_date); RETURN NULL; END $$;
       CREATE TRIGGER note_use AFTER INSERT ON coupon_uses FOR EACH ROW EXECUTE FUNCTION note_use();`,
      [reading('events-now/all', 'events_now', ['id']), USE_COUPON],
    );
    await follow(world, 'events-now/all');
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    expect((await follow(world, 'events-now/all')).result).toEqual([{ id: 'u1' }]);
  });

  const RESERVED = `
    CREATE TABLE coupon_reservations (id TEXT PRIMARY KEY, coupon TEXT NOT NULL);
    CREATE TABLE coupon_uses (id TEXT PRIMARY KEY, coupon TEXT NOT NULL);
    INSERT INTO coupon_reservations VALUES ('h1', 'c1');`;
  const RESERVATIONS = reading('coupon-reservations/all', 'coupon_reservations', ['id']);

  it.each([
    ['a delete', `DELETE FROM coupon_reservations WHERE coupon = NEW.coupon`],
    ['a truncate', `TRUNCATE coupon_reservations`],
  ])('a read straight after a vex write shows what %s in its trigger did', async (_, statement) => {
    const world = await makeWorld(
      `${RESERVED}
       CREATE FUNCTION release() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${statement}; RETURN NULL; END $$;
       CREATE TRIGGER release AFTER INSERT ON coupon_uses FOR EACH ROW EXECUTE FUNCTION release();`,
      [RESERVATIONS, USE_COUPON],
    );
    await follow(world, 'coupon-reservations/all');
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    expect((await follow(world, 'coupon-reservations/all')).result).toEqual([]);
  });

  const UPSERTED = `
    CREATE TABLE coupon_counts (id TEXT PRIMARY KEY, n INT NOT NULL);
    CREATE TABLE coupon_notes (id SERIAL PRIMARY KEY, coupon TEXT NOT NULL);
    CREATE TABLE coupon_log (id SERIAL PRIMARY KEY, coupon TEXT NOT NULL);
    CREATE TABLE coupon_uses (id TEXT PRIMARY KEY, coupon TEXT NOT NULL);
    CREATE FUNCTION count_use() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO coupon_notes (coupon) VALUES (NEW.coupon);
      INSERT INTO coupon_counts VALUES (NEW.coupon, 1) ON CONFLICT (id) DO UPDATE SET n = coupon_counts.n + 1;
      RETURN NULL; END $$;
    CREATE TRIGGER count_use AFTER INSERT ON coupon_uses FOR EACH ROW EXECUTE FUNCTION count_use();
    CREATE FUNCTION log_it() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO coupon_log (coupon) VALUES (NEW.coupon); RETURN NULL; END $$;
    INSERT INTO coupon_counts VALUES ('c1', 4);`;
  const LOGGED = reading('coupon-log/all', 'coupon_log', ['coupon']);

  it("an upsert in a trigger may update: the table's update triggers are followed", async () => {
    const world = await makeWorld(
      `${UPSERTED} ALTER TABLE coupon_counts ADD COLUMN coupon TEXT GENERATED ALWAYS AS (id) STORED;
       CREATE TRIGGER log_it AFTER UPDATE ON coupon_counts FOR EACH ROW EXECUTE FUNCTION log_it();`,
      [LOGGED, USE_COUPON],
    );
    await follow(world, 'coupon-log/all');
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    expect((await follow(world, 'coupon-log/all')).result).toEqual([{ coupon: 'c1' }]);
  });

  it("…and only the insert of the upsert's own statement: another insert in the body does not follow update triggers", async () => {
    const world = await makeWorld(`${UPSERTED} CREATE TRIGGER log_it AFTER UPDATE ON coupon_notes FOR EACH ROW EXECUTE FUNCTION log_it();`, [LOGGED, USE_COUPON]);
    const open = await follow(world, 'coupon-log/all');
    const before = world.fetches();
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect([world.fetches() - before, open.changes]).toEqual([0, []]);
  });

  it.each([
    ['runs text as SQL', `EXECUTE format('UPDATE coupon_reservations SET coupon = %L', NEW.coupon)`],
    ['opens a DO block', `DO 'BEGIN NULL; END'`],
    ['uses COPY', `COPY coupon_reservations TO STDOUT`],
    ['uses CREATE', `CREATE TEMP TABLE IF NOT EXISTS scratch (id TEXT)`],
    ['calls a function of the app', `PERFORM reserve_more(NEW.coupon)`],
    ['quotes a name', `UPDATE "coupon_reservations" SET coupon = NEW.coupon`],
  ])('a trigger that %s is one vex cannot read, and is named', async (_, statement) => {
    const world = await makeWorld(
      `${RESERVED}
       CREATE FUNCTION reserve_more(coupon TEXT) RETURNS void LANGUAGE sql AS 'SELECT 1';
       CREATE FUNCTION release() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${statement}; RETURN NULL; END $$;
       CREATE TRIGGER release AFTER INSERT ON coupon_uses FOR EACH ROW EXECUTE FUNCTION release();`,
      [RESERVATIONS],
    );
    expect(world.warned.filter((message) => /cannot read what a trigger on coupon_uses writes/.test(message))).toHaveLength(1);
  });

  it('a table a writing trigger only looks at is not read again after the write', async () => {
    const world = await makeWorld(
      `${COUNTED}
       CREATE TABLE coupon_log (id SERIAL PRIMARY KEY, coupon TEXT NOT NULL);
       CREATE FUNCTION log_use() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO coupon_log (coupon) SELECT id FROM coupons WHERE id = NEW.coupon; RETURN NULL; END $$;
       CREATE TRIGGER log_use AFTER INSERT ON coupon_uses FOR EACH ROW EXECUTE FUNCTION log_use();
       DROP TRIGGER count_use ON coupon_uses;`,
      [COUPONS, USE_COUPON],
    );
    const open = await follow(world, 'coupons/all');
    const before = world.fetches();
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect([world.fetches() - before, open.changes]).toEqual([0, []]);
  });

  it('a table a trigger that writes nothing looks at is not read again after the write', async () => {
    const world = await makeWorld(
      `CREATE TABLE coupons (id TEXT PRIMARY KEY, used INT NOT NULL DEFAULT 0);
       CREATE TABLE coupon_uses (id TEXT PRIMARY KEY, coupon TEXT NOT NULL);
       CREATE FUNCTION known_coupon() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NOT EXISTS (SELECT 1 FROM coupons WHERE id = NEW.coupon) THEN RAISE EXCEPTION 'no such coupon'; END IF; RETURN NEW; END $$;
       CREATE TRIGGER known_coupon BEFORE INSERT ON coupon_uses FOR EACH ROW EXECUTE FUNCTION known_coupon();
       INSERT INTO coupons VALUES ('c1', 0);`,
      [COUPONS, USE_COUPON],
    );
    const open = await follow(world, 'coupons/all');
    const before = world.fetches();
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect([world.fetches() - before, open.changes]).toEqual([0, []]);
  });

  it('a trigger vex cannot read is not named where the database tells nothing', async () => {
    const world = await makeWorld(
      `CREATE TABLE coupons (id TEXT PRIMARY KEY, used INT NOT NULL DEFAULT 0);
       CREATE TABLE coupon_uses (id TEXT PRIMARY KEY, coupon TEXT NOT NULL);
       CREATE FUNCTION count_use() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN EXECUTE format('UPDATE coupons SET used = used + 1 WHERE id = %L', NEW.coupon); RETURN NULL; END $$;
       CREATE TRIGGER count_use AFTER INSERT ON coupon_uses FOR EACH ROW EXECUTE FUNCTION count_use();`,
      [COUPONS],
      { source: () => undefined },
    );
    expect(world.warned.filter((message) => /cannot read what a trigger/.test(message))).toEqual([]);
  });

  it('a trigger vex cannot read is named once the engine reads the database, and what it writes is still told', async () => {
    const world = await makeWorld(
      `CREATE TABLE coupons (id TEXT PRIMARY KEY, used INT NOT NULL DEFAULT 0);
       CREATE TABLE coupon_uses (id TEXT PRIMARY KEY, coupon TEXT NOT NULL);
       CREATE FUNCTION count_use() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN EXECUTE format('UPDATE coupons SET used = used + 1 WHERE id = %L', NEW.coupon); RETURN NULL; END $$;
       CREATE TRIGGER count_use AFTER INSERT ON coupon_uses FOR EACH ROW EXECUTE FUNCTION count_use();
       INSERT INTO coupons VALUES ('c1', 0);`,
      [COUPONS, USE_COUPON],
    );
    await world.db.exec(
      `CREATE TABLE gift_cards (id TEXT PRIMARY KEY, spent INT NOT NULL DEFAULT 0);
       CREATE TRIGGER count_card_use AFTER UPDATE ON gift_cards FOR EACH ROW EXECUTE FUNCTION count_use();`,
    );
    await world.engine.introspect();
    expect(world.warned.filter((message) => /cannot read what a trigger on .* writes/.test(message)).map((message) => /trigger on ([\w, ]+) writes/.exec(message)?.[1])).toEqual(['coupon_uses', 'gift_cards']);
    const open = await follow(world, 'coupons/all');
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    await shows(open.changes, [{ id: 'c1', used: 1 }]);
  });

  it('an insert that meets a conflict fires the update triggers, and what they write is told', async () => {
    const world = await makeWorld(
      `CREATE TABLE stock (id TEXT PRIMARY KEY, n INT NOT NULL);
       CREATE TABLE moves (id SERIAL PRIMARY KEY, what TEXT NOT NULL);
       CREATE FUNCTION log_move() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO moves (what) VALUES (NEW.id); RETURN NULL; END $$;
       CREATE TRIGGER log_move AFTER UPDATE ON stock FOR EACH ROW EXECUTE FUNCTION log_move();
       INSERT INTO stock VALUES ('s1', 1);`,
      [reading('moves/all', 'moves', ['what'])],
    );
    const open = await follow(world, 'moves/all');
    await world.db.query(`INSERT INTO stock VALUES ('s1', 2) ON CONFLICT (id) DO UPDATE SET n = EXCLUDED.n`);
    await shows(open.changes, [{ what: 's1' }]);
  });

  it('a key changed under ON UPDATE CASCADE reaches the reads of the rows that refer to it', async () => {
    const world = await makeWorld(
      `CREATE TABLE teams (code TEXT PRIMARY KEY);
       CREATE TABLE players (id TEXT PRIMARY KEY, team TEXT REFERENCES teams (code) ON UPDATE CASCADE);
       INSERT INTO teams VALUES ('red'); INSERT INTO players VALUES ('p1', 'red');`,
      [reading('players/all', 'players', ['id', 'team'])],
    );
    const open = await follow(world, 'players/all');
    await world.db.query(`UPDATE teams SET code = 'blue'`);
    await shows(open.changes, [{ id: 'p1', team: 'blue' }]);
  });

  it('a TRUNCATE of two tables reaches both', async () => {
    const world = await makeWorld(
      `CREATE TABLE a (id INT PRIMARY KEY); CREATE TABLE b (id INT PRIMARY KEY); INSERT INTO a VALUES (1); INSERT INTO b VALUES (2);`,
      [reading('a/all', 'a', ['id']), reading('b/all', 'b', ['id'])],
    );
    const [a, b] = [await follow(world, 'a/all'), await follow(world, 'b/all')];
    await world.db.query(`TRUNCATE a, b`);
    await shows(a.changes, []);
    await shows(b.changes, []);
  });

  it('a row written to a partition directly, or to an inheritance child, reaches the reads of its parent', async () => {
    const world = await makeWorld(
      `CREATE TABLE events (id INT, at DATE NOT NULL, PRIMARY KEY (id, at)) PARTITION BY RANGE (at);
       CREATE TABLE events_2026 PARTITION OF events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
       CREATE TABLE people (id TEXT PRIMARY KEY); CREATE TABLE kids () INHERITS (people);`,
      [reading('events/all', 'events', ['id']), reading('people/all', 'people', ['id'])],
    );
    const [events, people] = [await follow(world, 'events/all'), await follow(world, 'people/all')];
    await world.db.query(`INSERT INTO events_2026 VALUES (1, '2026-03-01')`);
    await world.db.query(`INSERT INTO kids VALUES ('k1')`);
    await shows(events.changes, [{ id: 1 }]);
    await shows(people.changes, [{ id: 'k1' }]);
  });

  it('a row written to a partition two levels down reaches the reads of the top, and a write to the top reaches the reads of the partition', async () => {
    const world = await makeWorld(
      `CREATE TABLE events (id INT, at DATE NOT NULL, PRIMARY KEY (id, at)) PARTITION BY RANGE (at);
       CREATE TABLE events_2026 PARTITION OF events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01') PARTITION BY RANGE (at);
       CREATE TABLE events_2026_03 PARTITION OF events_2026 FOR VALUES FROM ('2026-03-01') TO ('2026-04-01');`,
      [reading('events/all', 'events', ['id']), reading('events-march/all', 'events_2026_03', ['id'])],
    );
    const [events, march] = [await follow(world, 'events/all'), await follow(world, 'events-march/all')];
    await world.db.query(`INSERT INTO events_2026_03 VALUES (1, '2026-03-01')`);
    await shows(events.changes, [{ id: 1 }]);
    await world.db.query(`INSERT INTO events VALUES (2, '2026-03-02')`);
    await shows(march.changes, [{ id: 1 }, { id: 2 }]);
  });

  it('a probe of a link lost meanwhile does not close the link opened after it', async () => {
    const losses: (() => void)[] = [];
    const closed: number[] = [];
    let heard: ((change: Change) => void) | undefined;
    const warned: string[] = [];
    const feed = createChangeFeed({
      source: {
        listen: async (hear, lost) => {
          const link = losses.push(lost);
          heard = hear;
          return async () => void closed.push(link);
        },
        probe: async (probe) => {
          if (losses.length > 1) heard?.({ probe });
        },
        counters: async () => new Map(),
      },
      followed: () => [],
      tells: () => true,
      changed: () => {},
      allChanged: () => {},
      config: { everyMs: 1_000, probeMs: 0, answerMs: 200 },
      warn: (message) => void warned.push(message),
    });
    await feed.start();
    losses[0]!();
    await vi.waitFor(() => expect([losses.length, closed, feed.hearing()]).toEqual([2, [1], true]), { timeout: 3_000, interval: 10 });
    expect(warned).toEqual([]);
    await feed.stop();
  });

  it('stopping while a probe waits for its answer does not wait for it', async () => {
    const feed = createChangeFeed({
      source: { listen: async () => async () => {}, probe: async () => {}, counters: async () => new Map() },
      followed: () => [],
      tells: () => true,
      changed: () => {},
      allChanged: () => {},
      config: { everyMs: 60_000, probeMs: 0, answerMs: 5_000 },
    });
    await feed.start();
    const began = Date.now();
    await feed.stop();
    expect(Date.now() - began).toBeLessThan(2_500);
  });

  it('stopping while a lost link is opened again does not wait for that link to be proven', async () => {
    const losses: (() => void)[] = [];
    let opening: (() => void) | undefined;
    const feed = createChangeFeed({
      source: {
        listen: async (hear, lost) => {
          losses.push(lost);
          if (losses.length > 1) await new Promise<void>((resolve) => (opening = resolve));
          return async () => {};
        },
        probe: async () => {},
        counters: async () => new Map(),
      },
      followed: () => [],
      tells: () => true,
      changed: () => {},
      allChanged: () => {},
      config: { everyMs: 20, probeMs: 0, answerMs: 5_000 },
    });
    await feed.start();
    losses[0]?.();
    await vi.waitFor(() => expect(opening).toBeDefined());
    const began = Date.now();
    const stopping = feed.stop();
    opening?.();
    await stopping;
    expect(Date.now() - began).toBeLessThan(2_500);
  });

  it('a read followed after the engine stopped opens no connection', async () => {
    let listens = 0;
    const world = await makeWorld(COUNTED, [COUPONS], {
      source: (inner) => ({
        ...inner,
        listen: (heard, lost) => {
          listens += 1;
          return inner.listen!(heard, lost);
        },
      }),
    });
    await world.engine.rows.stop();
    await follow(world, 'coupons/all');
    expect(listens).toBe(0);
  });

  it('rows read before the database was listened to are read again when a read is followed', async () => {
    const world = await makeWorld(COUNTED, [COUPONS]);
    const before = await handleQuery({ engine: world.engine, locked: true, scopePolicy: policy }, { fingerprint: 'coupons/all', context: {} }, { userId: 'u' });
    expect((before.body as QueryResponse).result).toEqual([{ id: 'c1', used: 0 }]);
    await world.db.query(`UPDATE coupons SET used = 6`);
    expect((await follow(world, 'coupons/all')).result).toEqual([{ id: 'c1', used: 6 }]);
  });

  it('an adapter that says nothing of what was written has each followed read read again once per TTL', async () => {
    const world = await makeWorld(COUNTED, [COUPONS], { source: () => undefined, ttlMs: 100 });
    const open = await follow(world, 'coupons/all');
    await world.db.query(`UPDATE coupons SET used = 7`);
    await shows(open.changes, [{ id: 'c1', used: 7 }]);
  });

  it('what a rewrite rule writes is told', async () => {
    const world = await makeWorld(
      `CREATE TABLE ruled (id INT PRIMARY KEY); CREATE TABLE audit (what INT);
       CREATE RULE copy AS ON INSERT TO ruled DO ALSO INSERT INTO audit VALUES (NEW.id);`,
      [reading('audit/all', 'audit', ['what'])],
    );
    const open = await follow(world, 'audit/all');
    await world.db.query(`INSERT INTO ruled VALUES (5)`);
    await shows(open.changes, [{ what: 5 }]);
  });

  it('what a column default writes through a function is told', async () => {
    const world = await makeWorld(
      `CREATE TABLE counters (name TEXT PRIMARY KEY, n INT NOT NULL); INSERT INTO counters VALUES ('invoice', 0);
       CREATE FUNCTION next_invoice_no() RETURNS INT LANGUAGE plpgsql AS $$ DECLARE v INT; BEGIN UPDATE counters SET n = n + 1 WHERE name = 'invoice' RETURNING n INTO v; RETURN v; END $$;
       CREATE TABLE invoices (id TEXT PRIMARY KEY, no INT NOT NULL DEFAULT next_invoice_no());`,
      [reading('counters/all', 'counters', ['name', 'n']), { fingerprint: 'invoices/add', mutation: { op: 'insert', table: 'invoices', values: { id: { $context: 'id' } } } }],
    );
    const open = await follow(world, 'counters/all');
    await write(world, 'invoices/add', { id: 'i1' });
    await shows(open.changes, [{ name: 'invoice', n: 1 }]);
  });

  it('a statement trigger fires on a write that touched no row, and what it writes is told', async () => {
    const world = await makeWorld(
      `CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE audit_log (id SERIAL PRIMARY KEY, what TEXT NOT NULL);
       CREATE FUNCTION log_statement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO audit_log (what) VALUES (TG_OP); RETURN NULL; END $$;
       CREATE TRIGGER log_statement AFTER UPDATE ON notes FOR EACH STATEMENT EXECUTE FUNCTION log_statement();`,
      [reading('audit/all', 'audit_log', ['what']), { fingerprint: 'notes/edit', mutation: { op: 'update', table: 'notes', set: { body: { $context: 'body' } }, where: { eq: ['notes.id', { $context: 'id' }] } } }],
    );
    const open = await follow(world, 'audit/all');
    await write(world, 'notes/edit', { id: 'nobody', body: 'x' });
    await shows(open.changes, [{ what: 'UPDATE' }]);
  });

  it('a statement that wrote no row tells nothing', async () => {
    const world = await makeWorld(COUNTED, [COUPONS]);
    await follow(world, 'coupons/all');
    const heard = watching(world, ['coupons']);
    await vi.waitFor(() => expect(heard.hearing).toEqual([true]));
    await world.db.query(`UPDATE coupons SET used = 1 WHERE id = 'none'`);
    await world.db.query(`DELETE FROM coupons WHERE id = 'none'`);
    await world.db.query(`INSERT INTO coupons SELECT 'c2', 0 WHERE false`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(heard.changed).toEqual([]);
    await world.db.query(`UPDATE coupons SET used = 1 WHERE id = 'c1'`);
    await vi.waitFor(() => expect(heard.changed).toEqual([['coupons']]));
  });

  it('a cascade through a table the engine was not given still reaches the reads past it', async () => {
    const world = await makeWorld(
      `CREATE TABLE projects (id TEXT PRIMARY KEY);
       CREATE TABLE milestones (id TEXT PRIMARY KEY, project TEXT REFERENCES projects (id) ON DELETE CASCADE);
       CREATE TABLE tasks (id TEXT PRIMARY KEY, milestone TEXT REFERENCES milestones (id) ON DELETE CASCADE);
       INSERT INTO projects VALUES ('p1'); INSERT INTO milestones VALUES ('m1', 'p1'); INSERT INTO tasks VALUES ('t1', 'm1');`,
      [reading('tasks/all', 'tasks', ['id']), { fingerprint: 'projects/remove', mutation: { op: 'delete', table: 'projects', where: { eq: ['projects.id', { $context: 'id' }] } } }],
      { entities: ['projects', 'tasks'] },
    );
    const open = await follow(world, 'tasks/all');
    await write(world, 'projects/remove', { id: 'p1' });
    await shows(open.changes, []);
  });

  it('a read straight after a vex delete shows what the delete cascaded to', async () => {
    const world = await makeWorld(
      `CREATE TABLE lists (id TEXT PRIMARY KEY);
       CREATE TABLE items (id TEXT PRIMARY KEY, list TEXT NOT NULL REFERENCES lists (id) ON DELETE CASCADE);
       INSERT INTO lists VALUES ('l1'); INSERT INTO items VALUES ('i1', 'l1');`,
      [reading('items/all', 'items', ['id']), { fingerprint: 'lists/remove', mutation: { op: 'delete', table: 'lists', where: { eq: ['lists.id', { $context: 'id' }] } } }],
    );
    await follow(world, 'items/all');
    await write(world, 'lists/remove', { id: 'l1' });
    expect((await follow(world, 'items/all')).result).toEqual([]);
  });

  it("another engine's write on the same database reaches this one's followed reads", async () => {
    const db = freshDatabase();
    const first = await makeWorld(COUNTED, [COUPONS], { db });
    const second = await makeWorld('', [USE_COUPON], { db, told: false });
    const open = await follow(first, 'coupons/all');
    await write(second, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    await shows(open.changes, [{ id: 'c1', used: 1 }]);
  });

  it("the engine's own write that cannot change a read is not read again, not when the database tells of it, nor at the re-checks after", async () => {
    const world = await makeWorld(
      `CREATE TABLE notes (id TEXT PRIMARY KEY, owner TEXT NOT NULL); INSERT INTO notes VALUES ('n1', 'ada');`,
      [
        { fingerprint: 'notes/ada', refresh: 'reactive', dsl: { from: ['notes'], fields: ['notes.id'], filter: { eq: ['notes.owner', 'ada'] } } },
        { fingerprint: 'notes/add', mutation: { op: 'insert', table: 'notes', values: { id: { $context: 'id' }, owner: { $context: 'owner' } } } },
      ],
      { ttlMs: 100 },
    );
    const open = await follow(world, 'notes/ada');
    const before = world.fetches();
    await write(world, 'notes/add', { id: 'n2', owner: 'ben' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(world.fetches()).toBe(before);
    expect(open.changes).toEqual([]);
    const { ruledOut, recheckedUnread, refreshes } = world.engine.rows.stats();
    expect([ruledOut, refreshes]).toEqual([1, 0]);
    expect(recheckedUnread).toBeGreaterThan(0);
  });
});

describe('where the database is not heard, its write counts are read', () => {
  it('a table without the trigger is counted while the rest are told', async () => {
    const world = await makeWorld(COUNTED, [COUPONS], { told: false });
    const open = await follow(world, 'coupons/all');
    await vi.waitFor(() => expect(world.warned.some((message) => /does not tell of \(.*\bcoupons\b/.test(message))).toBe(true));
    await world.db.query(`UPDATE coupons SET used = 3`);
    await shows(open.changes, [{ id: 'c1', used: 3 }]);
  });

  it('a table with one of its triggers turned off, or firing only for replication, is counted', async () => {
    const world = await makeWorld(COUNTED, [COUPONS]);
    await world.db.exec(`ALTER TABLE coupons ENABLE REPLICA TRIGGER vex_changed_update`);
    await world.engine.introspect();
    const open = await follow(world, 'coupons/all');
    await world.db.query(`UPDATE coupons SET used = 3`);
    await shows(open.changes, [{ id: 'c1', used: 3 }]);
  });

  it('a pool that cannot listen counts', async () => {
    const world = await makeWorld(COUNTED, [COUPONS], { source: ({ listen: _, ...rest }) => rest });
    const open = await follow(world, 'coupons/all');
    expect(world.warned.some((message) => message.includes('not telling this process'))).toBe(true);
    await world.db.query(`UPDATE coupons SET used = 4`);
    await shows(open.changes, [{ id: 'c1', used: 4 }]);
  });

  it('a link that takes LISTEN and passes nothing on is found out, and counted', async () => {
    const world = await makeWorld(COUNTED, [COUPONS], { source: (inner) => ({ ...inner, listen: (_heard, lost) => inner.listen!(() => {}, lost) }) });
    const open = await follow(world, 'coupons/all');
    await vi.waitFor(() => expect(world.warned.some((message) => message.includes('not telling this process'))).toBe(true));
    await world.db.query(`UPDATE coupons SET used = 5`);
    await shows(open.changes, [{ id: 'c1', used: 5 }]);
  });

  it('a link that is lost is counted meanwhile, listened to again, and what was written meanwhile is read', async () => {
    const losses: (() => void)[] = [];
    let listens = 0;
    const world = await makeWorld(COUNTED, [COUPONS], {
      source: (inner) => ({
        ...inner,
        listen: (heard, lost) => {
          listens += 1;
          losses.push(lost);
          return inner.listen!(heard, lost);
        },
      }),
    });
    const open = await follow(world, 'coupons/all');
    await world.db.query(`UPDATE coupons SET used = 6`);
    await shows(open.changes, [{ id: 'c1', used: 6 }]);
    losses[0]?.();
    await world.db.query(`UPDATE coupons SET used = 8`);
    await shows(open.changes, [{ id: 'c1', used: 8 }]);
    await vi.waitFor(() => expect(listens).toBe(2));
    await world.db.query(`UPDATE coupons SET used = 9`);
    await shows(open.changes, [{ id: 'c1', used: 9 }]);
  });
});

type Heard = { changed: string[][]; hearing: boolean[] };
const watching = (world: World, tables: string[]): Heard => {
  const heard: Heard = { changed: [], hearing: [] };
  world.engine.changes.watch(tables, { changed: (written) => heard.changed.push([...written]), hearing: (on) => heard.hearing.push(on) });
  return heard;
};

describe('a watch of tables', () => {
  it("hears a write made outside vex, and the engine's own, once the database is heard", async () => {
    const world = await makeWorld(COUNTED, [USE_COUPON]);
    const heard = watching(world, ['coupons']);
    await vi.waitFor(() => expect(heard.hearing).toEqual([true]));
    await world.db.query(`UPDATE coupons SET used = 2`);
    await vi.waitFor(() => expect(heard.changed).toEqual([['coupons']]));
    await write(world, 'coupon-uses/add', { id: 'u1', coupon: 'c1' });
    await vi.waitFor(() => expect(heard.changed).toEqual([['coupons'], ['coupons']]));
  });

  it('of a table the database does not tell of is not heard', async () => {
    const world = await makeWorld(COUNTED, [], { told: false });
    const heard = watching(world, ['coupons']);
    await vi.waitFor(() => expect(heard.hearing).toEqual([false]));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(heard.hearing).toEqual([false]);
  });

  it('through a pool that cannot listen, or an adapter that tells nothing, is not heard', async () => {
    const pool = await makeWorld(COUNTED, [], { source: ({ listen: _, ...rest }) => rest });
    const adapter = await makeWorld(COUNTED, [], { source: () => undefined });
    const heard = [watching(pool, ['coupons']), watching(adapter, ['coupons'])];
    await vi.waitFor(() => expect(heard.map((one) => one.hearing)).toEqual([[false], [false]]));
  });

  it('is told when a lost link is no longer heard, and when it is heard again', async () => {
    const losses: (() => void)[] = [];
    const world = await makeWorld(COUNTED, [], {
      source: (inner) => ({
        ...inner,
        listen: (heard, lost) => {
          losses.push(lost);
          return inner.listen!(heard, lost);
        },
      }),
    });
    const heard = watching(world, ['coupons']);
    await vi.waitFor(() => expect(heard.hearing).toEqual([true]));
    losses[0]?.();
    await vi.waitFor(() => expect(heard.hearing).toEqual([true, false, true]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(heard.changed).toEqual([]);
  });

  it('left alone for three real seconds beside a followed read, sends no query', async () => {
    let asked = 0;
    const world = await makeWorld(COUNTED, [COUPONS], {
      source: (inner) => ({ ...inner, probe: (token) => ((asked += 1), inner.probe(token)), counters: (tables) => ((asked += 1), inner.counters(tables)) }),
    });
    await follow(world, 'coupons/all');
    const heard = watching(world, ['coupons']);
    await vi.waitFor(() => expect(heard.hearing).toEqual([true]));
    const [fetched, before] = [world.fetches(), asked];
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect([world.fetches() - fetched, asked - before]).toEqual([0, 0]);
  });

  it('ends when the engine stops', async () => {
    const world = await makeWorld(COUNTED, []);
    const heard = watching(world, ['coupons']);
    await vi.waitFor(() => expect(heard.hearing).toEqual([true]));
    await world.engine.rows.stop();
    await world.db.query(`UPDATE coupons SET used = 2`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(heard).toEqual({ changed: [], hearing: [true] });
  });
});

describe('installChangeTriggers', () => {
  it('has every table told once, and one made later told at the next run', async () => {
    const db = freshDatabase();
    await db.exec(`CREATE TABLE a (id INT); CREATE TABLE b (id INT);`);
    const pool = createPglitePool(db);
    expect((await installChangeTriggers(pool)).sort()).toEqual(['a', 'b']);
    expect(await installChangeTriggers(pool)).toEqual([]);
    await db.exec(`CREATE TABLE c (id INT)`);
    expect(await installChangeTriggers(pool)).toEqual(['c']);
  });
});
