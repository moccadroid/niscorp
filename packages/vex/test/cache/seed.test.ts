import { describe, it, expect } from 'vitest';
import { createMemoryCache } from '../../src/cache/memory.js';
import { seedCache } from '../../src/cache/seed.js';
import type { SeedEntry, SeedMutation } from '../../src/cache/seed.js';
import type { CacheBackend, CacheEntry, OkCacheEntry, MutationCacheEntry } from '../../src/cache/cache.types.js';

const read: SeedEntry = {
  fingerprint: 'demo/list',
  intent: 'list things',
  shape: [{ name: '' }],
  dsl: { from: ['things'], fields: ['things.name'] },
};
const write: SeedMutation = {
  fingerprint: 'demo/rename',
  intent: 'rename a thing',
  mutation: { op: 'update', table: 'things', set: { name: { $context: 'name' } }, where: { eq: ['things.id', { $context: 'id' }] } },
};

const reorderKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(reorderKeys);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort().reverse()) out[key] = reorderKeys(source[key]);
    return out;
  }
  return value;
};

const jsonbLikeCache = (): { cache: CacheBackend; writes: () => number } => {
  const inner = createMemoryCache();
  let writes = 0;
  const cache: CacheBackend = {
    ...inner,
    get: async (key) => {
      const entry = await inner.get(key);
      return entry === undefined ? undefined : (reorderKeys(entry) as CacheEntry);
    },
    set: async (key, entry) => {
      writes += 1;
      await inner.set(key, entry);
    },
  };
  return { cache, writes: () => writes };
};

describe('seedCache', () => {
  it('stores protected rows: reads with identity IR, mutations linted', async () => {
    const cache = createMemoryCache();
    await seedCache(cache, [read, write]);
    const r = await cache.get('demo/list');
    expect(r?.kind).toBe('ok');
    expect(r?.protected).toBe(true);
    expect((r as { prismIr?: unknown }).prismIr).toBeDefined();
    const m = await cache.get('demo/rename');
    expect(m?.kind).toBe('mutation');
    expect(m?.protected).toBe(true);
  });

  it('leaves an unchanged entry untouched, even through jsonb key reordering', async () => {
    const { cache, writes } = jsonbLikeCache();
    await seedCache(cache, [read, write]);
    const landed = writes();
    await seedCache(cache, [read, write]);
    expect(writes()).toBe(landed);
  });

  it('refreshes a row whose authored definition changed', async () => {
    const cache = createMemoryCache();
    await seedCache(cache, [read]);
    const edited: SeedEntry = { ...read, shape: [{ name: '', slug: '' }], dsl: { from: ['things'], fields: ['things.name', 'things.slug'] } };
    await seedCache(cache, [edited]);
    const row = (await cache.get('demo/list')) as OkCacheEntry;
    expect(row.dsl).toEqual(edited.dsl);
    expect(row.shape).toEqual(edited.shape);
    expect(row.protected).toBe(true);
  });

  it('refreshes the compiled IR when only the mapping changed', async () => {
    const cache = createMemoryCache();
    await seedCache(cache, [read]);
    const before = ((await cache.get('demo/list')) as OkCacheEntry).prismIr;
    await seedCache(cache, [{ ...read, mapping: { $const: 42 } }]);
    const after = ((await cache.get('demo/list')) as OkCacheEntry).prismIr;
    expect(after?.meta.fingerprint).not.toBe(before?.meta.fingerprint);
  });

  it('refreshes an edited mutation', async () => {
    const cache = createMemoryCache();
    await seedCache(cache, [write]);
    const edited: SeedMutation = {
      ...write,
      mutation: { op: 'update', table: 'things', set: { name: { $context: 'name' }, note: { $context: 'note' } }, where: { eq: ['things.id', { $context: 'id' }] } },
    };
    await seedCache(cache, [edited]);
    const row = (await cache.get('demo/rename')) as MutationCacheEntry;
    expect(row.mutation).toEqual(edited.mutation);
    expect(row.protected).toBe(true);
  });

  it('reclaims a drifted row: unprotected or regenerated content converges to authored', async () => {
    const cache = createMemoryCache();
    await cache.set('demo/list', { kind: 'ok', dsl: { from: ['other'] }, createdAt: 1 });
    await seedCache(cache, [read]);
    const row = (await cache.get('demo/list')) as OkCacheEntry;
    expect(row.dsl).toEqual(read.dsl);
    expect(row.protected).toBe(true);
  });

  it('refuses an unkeyed update at seed time', async () => {
    const cache = createMemoryCache();
    const bad: SeedMutation = { fingerprint: 'demo/bad', intent: 'x', mutation: { op: 'update', table: 'things', set: { name: 'x' }, where: { eq: ['things.id', 'literal'] } } };
    await expect(seedCache(cache, [bad])).rejects.toThrow(/authoring lint/);
  });

  it('lints an EDIT to an already-landed mutation — a bad edit fails the boot, not just the first one', async () => {
    const cache = createMemoryCache();
    await seedCache(cache, [write]);
    const bad: SeedMutation = { ...write, mutation: { op: 'update', table: 'things', set: { name: 'x' }, where: { eq: ['things.id', 'literal'] } } };
    await expect(seedCache(cache, [bad])).rejects.toThrow(/authoring lint/);
  });

  it('carries the refresh mode, and a changed mode converges like any other edit', async () => {
    const { cache, writes } = jsonbLikeCache();
    await seedCache(cache, [{ ...read, refresh: 'reactive' }]);
    const stored = (await cache.get('demo/list')) as OkCacheEntry;
    expect(stored.refresh).toBe('reactive');
    await seedCache(cache, [{ ...read, refresh: 'reactive' }]);
    expect(writes()).toBe(1);
    await seedCache(cache, [read]);
    expect(writes()).toBe(2);
    expect(((await cache.get('demo/list')) as OkCacheEntry).refresh).toBeUndefined();
    await seedCache(cache, [{ ...read, refresh: 'snapshot' }]);
    expect(writes()).toBe(2);
  });
});

describe('seedCache — entries that share a mapping', () => {
  it('share what it compiles to; one with a mapping of its own, and one with none, have theirs', async () => {
    const mapping = { $map: { over: { $ref: '$.result' }, as: 'row', body: { $var: 'row.name' } } };
    const cache = createMemoryCache();
    await seedCache(cache, [
      { ...read, fingerprint: 'one', mapping },
      { ...read, fingerprint: 'other', mapping },
      { ...read, fingerprint: 'copy', mapping: structuredClone(mapping) },
      { ...read, fingerprint: 'none' },
    ]);
    const irOf = async (key: string): Promise<OkCacheEntry['prismIr']> => ((await cache.get(key)) as OkCacheEntry).prismIr;
    expect(await irOf('other')).toBe(await irOf('one'));
    expect(await irOf('copy')).not.toBe(await irOf('one'));
    expect((await irOf('copy'))?.meta.fingerprint).toBe((await irOf('one'))?.meta.fingerprint);
    expect((await irOf('none'))?.core).toEqual({ $ref: '$.result' });
  });
});
