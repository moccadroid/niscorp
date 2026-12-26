import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Hono } from 'hono';
import { VEX_LIVE_ENV, vex } from '../../src/adapters/hono/index.js';
import { createPostgresAdapter } from '../../src/adapters/postgres/index.js';
import type { Change, ChangeSource } from '../../src/adapters/postgres/index.js';
import { createMemoryCache } from '../../src/cache/memory.js';
import { seedCache } from '../../src/cache/seed.js';
import type { SeedEntry, SeedMutation } from '../../src/cache/seed.js';
import { createQueryEngine } from '../../src/engine/runtime.js';
import type { VexEvent } from '../../src/events.js';
import type { DatabaseAdapter, Row } from '../../src/adapters/adapter.types.js';
import type { DatabaseSchema } from '../../src/schemas/database.schema.js';
import type { ScopePolicy, ScopeValues } from '../../src/scope/scope.types.js';
import type { QueryEngine } from '../../src/types.js';

const MINUTE = 60_000;

const text = (name: string, primaryKey = false) => ({ name, type: 'text', normalizedType: 'string' as const, nullable: false, primaryKey });

const SCHEMA: DatabaseSchema = {
  entities: [
    {
      name: 'lessons',
      table: 'lessons',
      fields: [text('id', true), text('name'), text('day'), text('house'), { name: 'embedding', type: 'vector', normalizedType: 'vector', nullable: false, primaryKey: false }],
      relations: [],
      indexes: [{ name: 'lessons_pkey', fields: ['id'], unique: true, type: 'btree' }],
    },
  ],
};

const FIELDS = ['lessons.id', 'lessons.name'];
const SORT: { field: string; dir: 'asc' }[] = [{ field: 'lessons.id', dir: 'asc' }];

const ENTRIES: (SeedEntry | SeedMutation)[] = [
  { fingerprint: 'lessons/today', refresh: 'reactive', dsl: { from: ['lessons'], fields: FIELDS, filter: { eq: ['lessons.day', { $scope: 'today' }] }, sort: SORT } },
  { fingerprint: 'lessons/all', refresh: 'reactive', dsl: { from: ['lessons'], fields: FIELDS, sort: SORT } },
  { fingerprint: 'lessons/own', refresh: 'reactive', reach: 'own', dsl: { from: ['lessons'], fields: FIELDS, sort: SORT } },
  {
    fingerprint: 'lessons/stamped',
    refresh: 'reactive',
    shape: [{ name: '', at: '' }],
    dsl: { from: ['lessons'], fields: FIELDS, sort: SORT },
    mapping: {
      $map: { over: { $ref: '$.result' }, as: 'row', body: { name: { $get: { from: { $var: 'row' }, path: ['name'] } }, at: { $ref: '$.scope.time' } } },
    },
  },
  { fingerprint: 'lessons/like', refresh: 'reactive', dsl: { from: ['lessons'], fields: FIELDS, filter: { semantic: { field: 'lessons.embedding', query: { $context: 'said' }, minScore: 0.5 } } } },
  { fingerprint: 'lessons/once', dsl: { from: ['lessons'], fields: FIELDS, sort: SORT } },
  { fingerprint: 'lessons/rename', mutation: { op: 'update', table: 'lessons', set: { name: { $context: 'name' } }, where: { eq: ['lessons.id', { $context: 'id' }] } } },
];

const OPEN: ScopePolicy = { default: 'allow', entities: {} };
const HOUSE: ScopePolicy = { default: 'deny', entities: { lessons: { read: [{ match: 'house', to: 'house' }] } } };
const NOTHING: ScopePolicy = { default: 'deny', entities: {} };

type Lesson = { id: string; name: string; day: string; house: string };

type Person = { scope: () => ScopeValues | Promise<ScopeValues>; policy: ScopePolicy | undefined; atReach?: ScopePolicy };

let lessons: Lesson[];
let people: Record<string, Person>;
let queries: number;
let written: number;
let embedded: string[];
let events: VexEvent[];
let engine: QueryEngine;
let app: Hono;
let controller: AbortController;

// A row answers a statement when every value bound to it is one of the row's.
const answering = (params: readonly unknown[]): Row[] =>
  lessons.filter((lesson) => params.every((value) => typeof value !== 'string' || Object.values(lesson).includes(value))).map(({ id, name }) => ({ id, name }));

// A database that says what it writes: nothing is written here but through the engine.
const told = (): ChangeSource => {
  let heard: ((change: Change) => void) | undefined;
  return {
    listen: async (hear) => {
      heard = hear;
      return async () => {};
    },
    probe: async (probe) => heard?.({ probe }),
    counters: async () => new Map(),
  };
};

beforeEach(async () => {
  vi.useFakeTimers();
  controller = new AbortController();
  lessons = [
    { id: 'l1', name: 'Foil', day: 'mon', house: 'ember' },
    { id: 'l2', name: 'Epee', day: 'tue', house: 'ember' },
    { id: 'l3', name: 'Sabre', day: 'tue', house: 'tide' },
  ];
  people = {};
  queries = 0;
  written = 0;
  embedded = [];
  events = [];
  const postgres = createPostgresAdapter({ pool: { query: async () => ({ rows: [] }) } });
  const adapter: DatabaseAdapter = {
    id: postgres.id,
    compile: postgres.compile,
    capabilities: postgres.capabilities,
    introspect: async () => SCHEMA,
    execute: async (_query, params) => {
      queries += 1;
      return answering(params);
    },
    changes: told(),
  };
  const cache = createMemoryCache();
  await seedCache(cache, ENTRIES);
  const embed = async (said: string): Promise<number[]> => {
    embedded.push(said);
    return [1, 0];
  };
  engine = createQueryEngine({ adapter, cache, embed, scope: NOTHING, onEvent: (event) => events.push(event), rows: { ttlMs: MINUTE, debounceMs: 10 } });
  await engine.introspect();
  const personOf = (name: string | undefined): Person => people[name ?? ''] ?? { scope: () => ({}), policy: OPEN };
  app = vex({
    engine,
    locked: true,
    getScope: (c) => personOf(c.req.header('person')).scope(),
    getPolicy: (c) => personOf(c.req.header('person')).policy,
    getPolicyForReach: (c) => personOf(c.req.header('person')).atReach,
    mutations: {
      client: {
        query: async () => {
          written += 1;
          return { rows: [{ id: 'l1' }] };
        },
      },
    },
  });
});

afterEach(async () => {
  controller.abort();
  await engine.rows.stop();
  vi.useRealTimers();
});

const ask = async (person: string, fingerprint: string, context: Record<string, unknown> = {}, told: () => void = () => {}) => {
  const changes: unknown[] = [];
  const onChange = (answer: { result: unknown }): void => {
    told();
    changes.push(answer.result);
  };
  const response = await app.request(
    '/',
    { method: 'POST', headers: { 'content-type': 'application/json', person }, body: JSON.stringify({ fingerprint, context }) },
    { [VEX_LIVE_ENV]: { signal: controller.signal, onChange } },
  );
  const body: { result?: unknown } = await response.json();
  return { status: response.status, result: body.result, changes };
};

const errors = (): string[] => events.flatMap((event) => (event.type === 'rows.error' ? [event.message] : []));

const write = async (): Promise<void> => {
  engine.invalidate(['lessons']);
  await vi.advanceTimersByTimeAsync(20);
};

describe('a caller that asks to be told', () => {
  it('hears of a read that will answer again, and not of one that will not, or of a write', async () => {
    people['ada'] = { scope: () => ({}), policy: OPEN };
    const followed: string[] = [];
    for (const fingerprint of ['lessons/all', 'lessons/once', 'lessons/rename']) {
      const response = await app.request(
        '/',
        { method: 'POST', headers: { 'content-type': 'application/json', person: 'ada' }, body: JSON.stringify({ fingerprint, context: { id: 'l1', name: 'Foil II' } }) },
        { [VEX_LIVE_ENV]: { signal: controller.signal, onChange: () => {}, onFollow: () => followed.push(fingerprint) } },
      );
      expect(response.status).toBe(200);
    }
    expect(followed).toEqual(['lessons/all']);
  });
});

describe('a followed read and who is following it', () => {
  it('is asked again with the scope of now: a list left open moves to the next day', async () => {
    let today = 'mon';
    people['ada'] = { scope: () => ({ today }), policy: OPEN };
    const open = await ask('ada', 'lessons/today');
    expect(open.result).toEqual([{ id: 'l1', name: 'Foil' }]);
    today = 'tue';
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(open.changes).toEqual([[{ id: 'l2', name: 'Epee' }, { id: 'l3', name: 'Sabre' }]]);

    lessons[1] = { id: 'l2', name: 'Epee II', day: 'tue', house: 'ember' };
    await write();
    expect(open.changes[1]).toEqual([{ id: 'l2', name: 'Epee II' }, { id: 'l3', name: 'Sabre' }]);
  });

  it('a value only the mapping reads changes the answer, though no row did', async () => {
    let time = '16:00';
    people['ada'] = { scope: () => ({ time, house: 'tide' }), policy: HOUSE };
    const open = await ask('ada', 'lessons/stamped');
    time = '16:01';
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(open.changes).toEqual([[{ name: 'Sabre', at: '16:01' }]]);
  });

  it('is told only when the answer is another one', async () => {
    let time = '16:00';
    people['ada'] = { scope: () => ({ time }), policy: OPEN };
    const open = await ask('ada', 'lessons/all');
    for (const next of ['16:01', '16:02', '16:03']) {
      time = next;
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    expect(open.changes).toEqual([]);
    expect(queries).toBe(1);
  });

  it('an answer whose delivery threw is delivered at the next re-check', async () => {
    let busy = true;
    const open = await ask('ada', 'lessons/all', {}, () => {
      if (busy) throw new Error('not now');
    });
    lessons = lessons.slice(0, 1);
    await write();
    expect(errors()).toEqual(['not now']);
    busy = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(open.changes).toEqual([[{ id: 'l1', name: 'Foil' }]]);
  });

  it('is asked again though writes never stop', async () => {
    let today = 'mon';
    people['ada'] = { scope: () => ({ today }), policy: OPEN };
    const open = await ask('ada', 'lessons/today');
    today = 'tue';
    for (let spent = 0; spent <= MINUTE; spent += MINUTE / 4) {
      engine.invalidate(['lessons']);
      await vi.advanceTimersByTimeAsync(MINUTE / 4);
    }
    expect(open.changes).toEqual([[{ id: 'l2', name: 'Epee' }, { id: 'l3', name: 'Sabre' }]]);
  });

  it('two who shared rows no longer do when their scope parts them, and each gets their own', async () => {
    let adas = 'ember';
    people['ada'] = { scope: () => ({ house: adas }), policy: HOUSE };
    people['ben'] = { scope: () => ({ house: 'ember' }), policy: HOUSE };
    const ada = await ask('ada', 'lessons/all');
    const ben = await ask('ben', 'lessons/all');
    expect(queries).toBe(1);
    adas = 'tide';
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(ada.changes).toEqual([[{ id: 'l3', name: 'Sabre' }]]);
    expect(ben.changes).toEqual([]);

    lessons[0] = { id: 'l1', name: 'Foil II', day: 'mon', house: 'ember' };
    await write();
    expect(ada.changes).toHaveLength(1);
    expect(ben.changes).toEqual([[{ id: 'l1', name: 'Foil II' }, { id: 'l2', name: 'Epee' }]]);
  });

  it('each is asked in the async context of their own request, though they share a query', async () => {
    const calling = new AsyncLocalStorage<string>();
    const houses: Record<string, string> = { ada: 'ember', ben: 'ember' };
    const scope = (): ScopeValues => ({ house: houses[calling.getStore() ?? ''] });
    people['ada'] = { scope, policy: HOUSE };
    people['ben'] = { scope, policy: HOUSE };
    const ada = await calling.run('ada', () => ask('ada', 'lessons/all'));
    const ben = await calling.run('ben', () => ask('ben', 'lessons/all'));
    await vi.advanceTimersByTimeAsync(MINUTE);
    houses['ada'] = 'tide';
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(ada.changes).toEqual([[{ id: 'l3', name: 'Sabre' }]]);
    expect(ben.changes).toEqual([]);
  });

  it('a hundred on one answer are one query, and one more when they move to another day together', async () => {
    let today = 'mon';
    const everybody = Array.from({ length: 100 }, (_, i) => `p${i}`);
    for (const name of everybody) people[name] = { scope: () => ({ today, userId: name }), policy: OPEN };
    const open = await Promise.all(everybody.map((name) => ask(name, 'lessons/today')));
    expect(queries).toBe(1);
    today = 'tue';
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(queries).toBe(2);
    expect(open.every((one) => one.changes.length === 1)).toBe(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(queries).toBe(2);
  });

  it('what was asked in words is embedded once, not at every re-check', async () => {
    await ask('ada', 'lessons/like', { said: 'with a blade' });
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(queries).toBe(1);
    expect(embedded).toEqual(['with a blade']);
  });

  it('a bound value that changes every second costs one query a minute, and a write one', async () => {
    people['ada'] = { scope: () => ({ today: new Date().toISOString() }), policy: OPEN };
    await ask('ada', 'lessons/today');
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(queries).toBe(11);
    await write();
    expect(queries).toBe(12);
    expect(engine.rows.stats()).toMatchObject({ follows: 1, followers: 1 });
  });
});

describe('a followed read whose follower may no longer read it', () => {
  it('a role that was lost ends what it gave: nothing more is delivered, not even by a write, until it is back', async () => {
    people['ada'] = { scope: () => ({ house: 'ember' }), policy: HOUSE };
    const open = await ask('ada', 'lessons/all');
    people['ada'].policy = NOTHING;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(errors()).toHaveLength(1);
    lessons[0] = { id: 'l1', name: 'Foil II', day: 'mon', house: 'ember' };
    await write();
    expect(open.changes).toEqual([]);

    people['ada'].policy = HOUSE;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(open.changes).toEqual([[{ id: 'l1', name: 'Foil II' }, { id: 'l2', name: 'Epee' }]]);
  });

  it('a host that has no policy for them any more leaves them with the engine’s, as a request does', async () => {
    people['ada'] = { scope: () => ({ house: 'ember' }), policy: HOUSE };
    const open = await ask('ada', 'lessons/all');
    people['ada'].policy = undefined;
    await vi.advanceTimersByTimeAsync(MINUTE);
    lessons[0] = { id: 'l1', name: 'Foil II', day: 'mon', house: 'ember' };
    await write();
    expect(open.changes).toEqual([]);
    expect(errors()).toHaveLength(1);
  });

  it('an entry that declares a reach is asked again at that reach', async () => {
    people['ada'] = { scope: () => ({ house: 'tide' }), policy: OPEN, atReach: HOUSE };
    const open = await ask('ada', 'lessons/own');
    expect(open.result).toEqual([{ id: 'l3', name: 'Sabre' }]);
    delete people['ada'].atReach;
    await vi.advanceTimersByTimeAsync(MINUTE);
    lessons[2] = { id: 'l3', name: 'Sabre II', day: 'tue', house: 'tide' };
    await write();
    expect(open.changes).toEqual([]);
    expect(errors()[0]).toContain('own');
  });

  it('a scope that cannot be answered keeps the last answer, says so, and is asked for again a minute later', async () => {
    let today = 'mon';
    let reachable = true;
    people['ada'] = {
      scope: async () => {
        if (!reachable) throw new Error('who is asking could not be found out');
        return { today };
      },
      policy: OPEN,
    };
    const open = await ask('ada', 'lessons/today');
    today = 'tue';
    reachable = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(open.changes).toEqual([]);
    expect(errors()).toEqual(['who is asking could not be found out']);
    expect(events).toContainEqual({ type: 'rows.error', fingerprint: 'lessons/today', message: 'who is asking could not be found out' });
    reachable = true;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(open.changes).toEqual([[{ id: 'l2', name: 'Epee' }, { id: 'l3', name: 'Sabre' }]]);
  });
});

describe('a write made by a caller who could follow', () => {
  it('is run once, however long that caller stays', async () => {
    const sent = await ask('ada', 'lessons/rename', { id: 'l1', name: 'Foil II' });
    expect(sent.status).toBe(200);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(written).toBe(1);
  });
});

describe('many who follow one read', () => {
  it('are asked a part at a time, and all of them within the TTL', async () => {
    let asked = 0;
    for (let n = 0; n < 200; n += 1) people[`p${n}`] = { scope: () => ((asked += 1), {}), policy: OPEN };
    for (let n = 0; n < 200; n += 1) await ask(`p${n}`, 'lessons/all');
    asked = 0;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(asked).toBe(100);
    await vi.advanceTimersByTimeAsync(MINUTE / 2);
    expect(asked).toBe(200);
  });
});
