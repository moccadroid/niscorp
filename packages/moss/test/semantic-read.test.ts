import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { vector } from '@electric-sql/pglite-pgvector';
import { createPglitePool } from '@niscorp/vex/pglite';
import type { SeedEntry, SeedMutation } from '@niscorp/vex';
import { compile, execute } from '@niscorp/prism';
import { createData } from '../src/data';
import { mintDevToken } from '../src/identity';
import { defineApp } from '../src/manifest';
import type { NiscRuntime } from '../src/runtime';
import { createServer } from '../src/server';
import { createInternalWire } from '../src/server/hosts';
import { pristineDatabases } from './pristine-database';

const TABLES = [
  'CREATE EXTENSION vector',
  'CREATE TABLE news (id text PRIMARY KEY, studio_id text NOT NULL, embedding vector(3))',
  'CREATE TABLE posts (id text PRIMARY KEY, studio_id text NOT NULL, published_on date NOT NULL)',
  'CREATE TABLE post_embeddings (post_id text PRIMARY KEY REFERENCES posts (id), embedding vector(3) NOT NULL)',
];

// Neither the order they are stored in nor the order of their names is the order of distance to "aerial".
const ROWS = [
  "INSERT INTO news VALUES ('a-far', 'north', '[0.1,1,0]'), ('b-nearest', 'north', '[1,0.1,0]'), ('c-between', 'north', '[1,1,0]'), ('d-theirs', 'south', '[1,0,0]')",
  "INSERT INTO posts VALUES ('a-far', 'north', '2026-03-01'), ('b-nearest', 'north', '2026-01-01'), ('c-between', 'north', '2026-02-01'), ('d-theirs', 'south', '2026-02-01'), ('e-unread', 'north', '2026-02-01')",
  "INSERT INTO post_embeddings VALUES ('a-far', '[0.1,1,0]'), ('b-nearest', '[1,0.1,0]'), ('c-between', '[1,1,0]'), ('d-theirs', '[1,0,0]')",
];

const nearestNews: SeedEntry = {
  fingerprint: 'news/nearest',
  dsl: { from: ['news'], fields: ['news.id'], filter: { semantic: { field: 'news.embedding', query: { $context: 'q' } } }, limit: 10 },
};
const everyNews: SeedEntry = { fingerprint: 'news/all', dsl: { from: ['news'], fields: ['news.id'], sort: [{ field: 'news.id', dir: 'asc' }], limit: 10 } };
const nearestPosts: SeedEntry = {
  fingerprint: 'posts/nearest',
  refresh: 'reactive',
  dsl: { from: ['posts', 'post_embeddings'], fields: ['posts.id'], filter: { semantic: { field: 'post_embeddings.embedding', query: { $context: 'q' } } }, limit: 10 },
};
const nearestPostsOfAPeriod: SeedEntry = {
  fingerprint: 'posts/nearest-of-a-period',
  dsl: {
    from: ['posts', 'post_embeddings'],
    fields: ['posts.id'],
    filter: {
      and: [{ gte: ['posts.published_on', { $context: 'since' }] }, { semantic: { field: 'post_embeddings.embedding', query: { $context: 'q' } } }, { lt: ['posts.published_on', { $context: 'before' }] }],
    },
    limit: 10,
  },
};
const keepEmbeddings: SeedMutation = {
  fingerprint: 'posts/keep-embeddings',
  mutation: { op: 'insertEach', table: 'post_embeddings', items: { $context: 'embeddings' }, values: { post_id: { $item: 'post' }, embedding: { $item: 'embedding' } } },
};

const app = defineApp({
  charter: { public: [], member: { data: ['news.read', 'posts.read', 'post_embeddings.read'] }, indexer: { data: ['post_embeddings.write.insert'] } },
  behaviors: { news: { read: [{ match: 'studio_id', to: 'studioId' }] }, posts: { read: [{ match: 'studio_id', to: 'studioId' }] } },
  identity: { resolve: async (principal) => (principal === null ? { roles: ['public'], scope: {} } : { roles: ['member'], scope: { studioId: principal } }) },
  actions: {},
  entries: [nearestNews, everyNews, nearestPosts, nearestPostsOfAPeriod, keepEmbeddings],
});

const embed = vi.fn(async (text: string, _dimensions?: number): Promise<number[]> => (text === 'aerial' ? [1, 0, 0] : [0, 1, 0]));

const db = pristineDatabases()({ extensions: { vector } });
const pool = createPglitePool(db);
const runtime: NiscRuntime = {
  pool,
  db: pool,
  session: 'dev-open',
  migrations: 'apply',
  tables: [{ id: 'search.app', migrations: [{ description: 'texts and their embeddings', steps: [...TABLES, ...ROWS].map((sql) => ({ kind: 'sql', sql })) }] }],
};

// Booted as the file is read: no test's time limit counts it.
const searching = await createServer(app, { ...runtime, embed });
const without = await createServer(app, runtime);

const replay = (server: typeof searching, studio: string, fingerprint: string, context: Record<string, unknown>): Promise<Response> =>
  Promise.resolve(
    server.request('/api/vex', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mintDevToken(studio)}` },
      body: JSON.stringify({ fingerprint, context }),
    }),
  );

const found = async (studio: string, fingerprint: string, context: Record<string, unknown>): Promise<unknown> => (await replay(searching, studio, fingerprint, context)).json();

beforeEach(() => {
  embed.mockClear();
});

afterAll(async () => {
  searching.close();
  without.close();
  await db.close();
});

describe('a seeded read with a semantic filter, replayed through moss', () => {
  it('answers in order of distance, from the text embedded at the size of the column', async () => {
    expect(await found('north', 'news/nearest', { q: 'aerial' })).toMatchObject({ result: [{ id: 'b-nearest' }, { id: 'c-between' }, { id: 'a-far' }] });
    expect(await found('north', 'news/nearest', { q: 'floor' })).toMatchObject({ result: [{ id: 'a-far' }, { id: 'c-between' }, { id: 'b-nearest' }] });
    expect(embed.mock.calls).toEqual([
      ['aerial', 3],
      ['floor', 3],
    ]);
  });

  it('never answers a row the caller may not read, though it is the closest of all', async () => {
    expect(await found('south', 'news/nearest', { q: 'aerial' })).toMatchObject({ result: [{ id: 'd-theirs' }] });
    expect(await found('north', 'news/nearest', { q: 'aerial' })).toMatchObject({ result: [{ id: 'b-nearest' }, { id: 'c-between' }, { id: 'a-far' }] });
  });

  it('keeps the rows of a table to its rule when the embedding is in a table joined to it', async () => {
    expect(await found('north', 'posts/nearest', { q: 'aerial' })).toMatchObject({ result: [{ id: 'b-nearest' }, { id: 'c-between' }, { id: 'a-far' }] });
    expect(await found('south', 'posts/nearest', { q: 'aerial' })).toMatchObject({ result: [{ id: 'd-theirs' }] });
  });

  it('is narrowed by an ordinary filter beside it', async () => {
    expect(await found('north', 'posts/nearest-of-a-period', { q: 'aerial', since: '2026-02-01', before: '2026-04-01' })).toMatchObject({ result: [{ id: 'c-between' }, { id: 'a-far' }] });
    expect(await found('north', 'posts/nearest-of-a-period', { q: 'aerial', since: '2026-01-01', before: '2026-03-01' })).toMatchObject({ result: [{ id: 'b-nearest' }, { id: 'c-between' }] });
  });

  it('finds an embedding a machine role wrote, and an open screen is told of it without the text being embedded again', async () => {
    const call = new AbortController();
    const open = await createInternalWire(searching)(mintDevToken('north'))('/api/vex', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fingerprint: 'posts/nearest', context: { q: 'aerial' } }),
      signal: call.signal,
    });
    const later: unknown[] = [];
    open.onChange?.((body) => later.push(body));
    expect(await open.json()).toEqual([{ id: 'b-nearest' }, { id: 'c-between' }, { id: 'a-far' }]);

    await searching.executeAsOrThrow('indexer', 'posts/keep-embeddings', { embeddings: [{ post: 'e-unread', embedding: [1, 0.05, 0] }] });

    const nearest = [{ id: 'e-unread' }, { id: 'b-nearest' }, { id: 'c-between' }, { id: 'a-far' }];
    await vi.waitFor(() => expect(later).toEqual([nearest]), { timeout: 20_000 });
    expect(embed).toHaveBeenCalledTimes(1);
    call.abort();
    expect(await found('north', 'posts/nearest', { q: 'aerial' })).toMatchObject({ result: nearest });
  });
});

describe('a semantic filter in a query written for an intent', () => {
  it('is answered in order of distance, under the policy of who asked', async () => {
    const data = await createData({ pool, db: pool, storesSessions: false, tables: runtime.tables, charter: app.charter, behaviors: app.behaviors, embed });
    const ir = await compile({ $ref: '$.result' });
    const answered = await data.answerIntent(
      {
        generateDsl: async () => nearestNews.dsl,
        mapToShape: async (rows) => ({ ir, config: { $ref: '$.result' }, transformed: execute(ir, { result: JSON.parse(JSON.stringify(rows)) }) }),
      },
      { intent: 'the news nearest to a text', shape: [{ id: '' }], context: { q: 'aerial' } },
      { memoKey: 'member', roles: ['member'] },
      { studioId: 'north' },
    );
    expect(answered.result).toEqual([{ id: 'b-nearest' }, { id: 'c-between' }, { id: 'a-far' }]);
  });
});

describe('without `embed`', () => {
  it('every other read answers, and a semantic one says what it needs', async () => {
    expect(await (await replay(without, 'north', 'news/all', {})).json()).toMatchObject({ result: [{ id: 'a-far' }, { id: 'b-nearest' }, { id: 'c-between' }] });

    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refused = await replay(without, 'north', 'news/nearest', { q: 'aerial' });
    logged.mockRestore();
    expect(refused.status).toBe(500);
    expect(await refused.json()).toEqual({ error: 'execution_error', message: 'Semantic parameter "q" requires an embed function' });
  });
});
