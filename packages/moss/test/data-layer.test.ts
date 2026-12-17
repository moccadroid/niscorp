import { describe, it, expect, vi } from 'vitest';
import { createPglitePool } from '@niscorp/vex/pglite';
import { createMemoryCache } from '@niscorp/vex';
import type { ColumnUpgrader } from '@niscorp/vex';
import { createDataLayer } from '../src/data/engine';
import { vexRowsOf } from '../src/server/server';
import { pristineDatabases } from './pristine-database';

const freshDatabase = pristineDatabases();

const layerWith = async (vexConfig?: { defaultLimit?: number; maxLimit?: number }) => {
  const db = freshDatabase();
  const pool = createPglitePool(db);
  await pool.query('CREATE TABLE members (id text PRIMARY KEY, name text, card jsonb, grammar jsonb)');
  await pool.query(`INSERT INTO members VALUES ('m1', 'Ada', '{"n": 1}', NULL)`);
  await pool.query('CREATE VIEW member_cards AS SELECT id, card, grammar FROM members');
  const layer = await createDataLayer({ pool, cache: createMemoryCache(), ...(vexConfig !== undefined ? { vexConfig } : {}) });
  return { ...layer, pool };
};

const members = { from: ['members'], fields: ['members.id'] };

const upgrader: ColumnUpgrader = {
  stamp: { 'app.members': 1 },
  locate: () => [],
  upgrade: (document) => ({ document: { upgraded: document }, stamp: { 'app.members': 1 }, applied: [] }),
};

describe('the data layer — runtime.vexConfig', () => {
  it('unset, the engine runs on its own defaults; given upgraded columns, it upgrades them and refuses one the database lacks; the app’s views are the one list; an open read it cannot keep up to date is logged', async () => {
    const layer = await layerWith();
    expect(layer.engine.compile(members).sql).toMatch(/LIMIT 100$/);
    expect(layer.engine.compile({ ...members, limit: 5000 }).sql).toMatch(/LIMIT 1000$/);

    const upgrading = await createDataLayer({ pool: layer.pool, cache: createMemoryCache(), upgradedColumns: { members: { card: { stamp: 'grammar', kind: 'app.members/card' } } }, upgrader });
    await upgrading.engine.cache.set('members/cards', { kind: 'ok', dsl: { from: ['members'], fields: ['members.card', 'members.grammar'] }, requestHash: 'written-here', createdAt: 0 });
    const { result } = await upgrading.engine.execute({ fingerprint: 'members/cards', context: {} });
    expect(result).toEqual([{ card: { upgraded: { n: 1 } }, grammar: { 'app.members': 1 } }]);
    await expect(createDataLayer({ pool: layer.pool, cache: createMemoryCache(), upgradedColumns: { members: { card: { stamp: 'stamped', kind: 'k' } } }, upgrader })).rejects.toThrow('members.stamped');

    expect(layer.grants.filter((grant) => grant.startsWith('member_cards.'))).toEqual([]);
    expect(layer.views).toEqual([]);
    const cards = { kind: 'ok' as const, dsl: { from: ['member_cards'], fields: ['member_cards.card', 'member_cards.grammar'] }, requestHash: 'written-here', createdAt: 0 };
    await expect(createDataLayer({ pool: layer.pool, cache: createMemoryCache(), vexConfig: { views: ['member_cards'] } })).rejects.toThrow('moss: views are listed in `defineApp({ views, viewExtensions })`');
    const viewing = await createDataLayer({ pool: layer.pool, cache: createMemoryCache(), views: ['member_cards'], upgradedColumns: { members: { card: { stamp: 'grammar', kind: 'app.members/card' } } }, upgrader });
    expect(viewing.grants.filter((grant) => grant.startsWith('member_cards.'))).toEqual(['member_cards.read']);
    expect(viewing.views).toEqual([{ name: 'member_cards', reads: ['members'] }]);
    await viewing.engine.cache.set('members/site-cards', cards);
    expect((await viewing.engine.execute({ fingerprint: 'members/site-cards', context: {} })).result).toEqual([{ card: { n: 1 }, grammar: null }]);
    const upgradingView = await createDataLayer({ pool: layer.pool, cache: createMemoryCache(), views: ['member_cards'], upgradedColumns: { member_cards: { card: { stamp: 'grammar', kind: 'app.members/card' } } }, upgrader });
    await upgradingView.engine.cache.set('members/site-cards', cards);
    expect((await upgradingView.engine.execute({ fingerprint: 'members/site-cards', context: {} })).result).toEqual([{ card: { upgraded: { n: 1 } }, grammar: { 'app.members': 1 } }]);

    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await layer.engine.cache.set('members/all', { kind: 'ok', dsl: members, refresh: 'reactive', requestHash: 'written-here', createdAt: 0 });
    const open = new AbortController();
    await layer.engine.execute({ fingerprint: 'members/all', context: {} }, { signal: open.signal, onChange: () => {} });
    await layer.pool.query('ALTER TABLE members RENAME TO people');
    layer.engine.invalidate(['members']);
    await vi.waitFor(() => expect(logged.mock.calls).toEqual([['[moss/reads] an open read could not be kept up to date entry="members/all" code="42P01"']]));
    open.abort();
    logged.mockRestore();
  });

  it('`vexRows` is the engine’s rows cache', async () => {
    const { pool } = await layerWith();
    const layer = await createDataLayer({ pool, cache: createMemoryCache(), vexRows: { maxEntries: 1 } });
    for (const fingerprint of ['members/a', 'members/b']) {
      await layer.engine.cache.set(fingerprint, { kind: 'ok', dsl: { ...members, filter: { eq: ['members.id', fingerprint] } }, refresh: 'reactive', requestHash: 'written-here', createdAt: 0 });
      await layer.engine.execute({ fingerprint, context: {} });
    }
    expect(layer.engine.rows.stats()).toMatchObject({ entries: 1, evictions: 1 });
  });

  it('with a fabric, a followed read is read again each minute though nothing wrote here; without one it is not', async () => {
    const readsInAMinute = async (fabric: boolean): Promise<number> => {
      const { pool } = await layerWith();
      let reads = 0;
      const counted = { ...pool, query: ((sql: string, params?: unknown[]) => (sql.includes('FROM members') && (reads += 1), pool.query(sql, params))) as typeof pool.query };
      const runtime = fabric ? { fabric: { publish: () => undefined, subscribe: () => () => undefined } } : {};
      vi.useFakeTimers({ toFake: ['setInterval', 'Date'] });
      try {
        const layer = await createDataLayer({ pool: counted, cache: createMemoryCache(), vexRows: vexRowsOf(runtime) });
        await layer.engine.cache.set('members/all', { kind: 'ok', dsl: members, refresh: 'reactive', requestHash: 'written-here', createdAt: 0 });
        const open = new AbortController();
        await layer.engine.execute({ fingerprint: 'members/all', context: {} }, { signal: open.signal, onChange: () => undefined, callerNow: () => ({}) });
        const before = reads;
        await vi.advanceTimersByTimeAsync(60_000);
        await new Promise((resolve) => setTimeout(resolve, 50));
        open.abort();
        layer.engine.rows.stop();
        return reads - before;
      } finally {
        vi.useRealTimers();
      }
    };
    expect(await readsInAMinute(true)).toBe(1);
    expect(await readsInAMinute(false)).toBe(0);
  });

  it('set, its numbers are the engine\'s', async () => {
    const layer = await layerWith({ defaultLimit: 20, maxLimit: 5000 });
    expect(layer.engine.compile(members).sql).toMatch(/LIMIT 20$/);
    expect(layer.engine.compile({ ...members, limit: 5000 }).sql).toMatch(/LIMIT 5000$/);
  });
});
