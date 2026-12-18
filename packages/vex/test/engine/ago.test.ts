import { describe, it, expect, afterEach, vi } from 'vitest';
import { createPglitePool } from '../../src/adapters/pglite/index.js';
import { createPostgresAdapter, installChangeTriggers } from '../../src/adapters/postgres/index.js';
import type { DatabaseAdapter } from '../../src/adapters/adapter.types.js';
import { createMemoryCache } from '../../src/cache/memory.js';
import { seedCache } from '../../src/cache/seed.js';
import type { SeedEntry } from '../../src/cache/seed.js';
import { createQueryEngine } from '../../src/engine/runtime.js';
import type { Filter } from '../../src/schemas/filter.schema.js';
import type { QueryResponse } from '../../src/schemas/request.schema.js';
import { ago } from '../../src/index.js';
import type { QueryEngine, ScopeValues } from '../../src/index.js';
import { freshDatabase } from '../fresh-database';

const SPAN = 2_000;
const policy = { default: 'allow' as const, entities: {} };
const engines: QueryEngine[] = [];
const controllers: AbortController[] = [];

afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.abort();
  await Promise.all(engines.splice(0).map((engine) => engine.rows.stop()));
});

const scans = (filter: Filter): SeedEntry => ({ fingerprint: 'scans', refresh: 'reactive', dsl: { from: ['scans'], fields: ['scans.id'], filter, sort: [{ field: 'scans.id', dir: 'asc' }] } });

// Rows `ages` old, in ms, when the world is ready.
const world = async (entry: SeedEntry, ages: number[], { ttlMs, slowFirst = 0 }: { ttlMs?: number; slowFirst?: number } = {}) => {
  const db = freshDatabase();
  await db.exec(`CREATE TABLE scans (id TEXT PRIMARY KEY, scanned_at TIMESTAMPTZ NOT NULL);`);
  const pool = createPglitePool(db);
  await installChangeTriggers(pool);
  const inner = createPostgresAdapter({ pool });
  let fetches = 0;
  const adapter: DatabaseAdapter = {
    ...inner,
    execute: async (query, params) => {
      fetches += 1;
      if (fetches === 1 && slowFirst > 0) {
        const rows = await inner.execute(query, params);
        await new Promise((resolve) => setTimeout(resolve, slowFirst));
        return rows;
      }
      return inner.execute(query, params);
    },
  };
  const cache = createMemoryCache();
  await seedCache(cache, [entry]);
  const engine = createQueryEngine({ adapter, cache, rows: { debounceMs: 1, ...(ttlMs !== undefined ? { ttlMs } : {}) } });
  engines.push(engine);
  await engine.introspect();
  for (const [i, age] of ages.entries()) await db.query(`INSERT INTO scans VALUES ($1, now() - $2 * interval '1 millisecond')`, [`s${String(i)}`, age]);
  const follow = async (scope: () => ScopeValues, { callerNow = true }: { callerNow?: boolean } = {}) => {
    const controller = new AbortController();
    controllers.push(controller);
    const changes: unknown[] = [];
    const first = await engine.execute(
      { fingerprint: 'scans', context: {} },
      {
        locked: true,
        scopePolicy: policy,
        scope: scope(),
        signal: controller.signal,
        onChange: (response: QueryResponse) => changes.push(response.result),
        ...(callerNow ? { callerNow: () => ({ scope: scope() }) } : {}),
      },
    );
    return { first: first.result, changes };
  };
  return { engine, follow, fetches: () => fetches };
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const NEWER = { gt: ['scans.scanned_at', { $scope: 'scanFrom' }] } satisfies Filter;

describe('ago(span) in a scope value', () => {
  it('callers with the same other scope share one read, fetched again when its oldest row leaves the window, and not at all once none is left', async () => {
    const { follow, fetches } = await world(scans(NEWER), [SPAN - 600, SPAN - 1_400]);
    const ada = await follow(() => ({ scanFrom: ago(SPAN) }));
    const ben = await follow(() => ({ scanFrom: ago(SPAN) }));
    expect([ada.first, ben.first, fetches()]).toEqual([[{ id: 's0' }, { id: 's1' }], [{ id: 's0' }, { id: 's1' }], 1]);
    await vi.waitFor(() => expect([ada.changes, ben.changes]).toEqual([[[{ id: 's1' }], []], [[{ id: 's1' }], []]]), { timeout: 5_000, interval: 20 });
    expect(fetches()).toBe(3);
    await pause(1_000);
    expect(fetches()).toBe(3);
  });

  it('is not fetched again at each re-check while its rows stay in the window', async () => {
    const { follow, fetches } = await world(scans(NEWER), [0], { ttlMs: 50 });
    await follow(() => ({ scanFrom: ago(60_000) }));
    await pause(400);
    expect(fetches()).toBe(1);
  });

  it('bound anywhere else, it is the moment now − span, fetched again at each re-check as before', async () => {
    const { follow, fetches } = await world(scans({ or: [NEWER, { eq: ['scans.id', 'none'] }] }), [0], { ttlMs: 50 });
    const { first } = await follow(() => ({ scanFrom: ago(60_000) }));
    expect(first).toEqual([{ id: 's0' }]);
    await pause(400);
    expect(fetches()).toBeGreaterThan(3);
  });

  it('bound anywhere else in a read followed with no callerNow, it is still fetched again at each re-check', async () => {
    const { follow, fetches } = await world(scans({ or: [NEWER, { eq: ['scans.id', 'none'] }] }), [0], { ttlMs: 50 });
    await follow(() => ({ scanFrom: ago(60_000) }), { callerNow: false });
    await pause(400);
    expect(fetches()).toBeGreaterThan(3);
  });

  it('bound a second time in the same read, it is no window: the moment, fetched again at each re-check', async () => {
    const twice = scans({ and: [NEWER, { lte: ['scans.scanned_at', { $scope: 'scanFrom' }] }] });
    const { follow, fetches } = await world(twice, [0], { ttlMs: 50 });
    await follow(() => ({ scanFrom: ago(60_000) }));
    await pause(400);
    expect(fetches()).toBeGreaterThan(3);
  });

  it('a deadline already passed when the rows arrive fetches once more at once', async () => {
    const { follow, fetches } = await world(scans(NEWER), [SPAN - 300], { slowFirst: 600 });
    const { first, changes } = await follow(() => ({ scanFrom: ago(SPAN) }));
    expect(first).toEqual([{ id: 's0' }]);
    await vi.waitFor(() => expect([changes.at(-1), fetches()]).toEqual([[], 2]), { timeout: 3_000, interval: 10 });
  });

  it('a span that is not a whole number of milliseconds above 0 is refused, naming the scope value', async () => {
    const { engine } = await world(scans(NEWER), []);
    await expect(engine.execute({ fingerprint: 'scans', context: {} }, { locked: true, scopePolicy: policy, scope: { scanFrom: ago(1.5) } })).rejects.toThrow(/"scanFrom" is ago\(1\.5\)/);
  });

  it('a read that is not followed binds the moment', async () => {
    const { engine } = await world(scans(NEWER), [SPAN - 500, SPAN + 500]);
    const { result } = await engine.execute({ fingerprint: 'scans', context: {} }, { locked: true, scopePolicy: policy, scope: { scanFrom: ago(SPAN) } });
    expect(result).toEqual([{ id: 's0' }]);
  });
});
