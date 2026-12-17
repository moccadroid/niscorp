import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { vector } from '@electric-sql/pglite-pgvector';
import { createPglitePool } from '../../src/adapters/pglite/index.js';
import { createPostgresAdapter } from '../../src/adapters/postgres/index.js';
import { createQueryEngine } from '../../src/engine/runtime.js';
import { createMemoryCache } from '../../src/cache/memory.js';
import { QuerySchema } from '../../src/schemas/query.schema.js';
import type { Query } from '../../src/schemas/query.schema.js';
import type { Filter } from '../../src/schemas/filter.schema.js';
import type { QueryResponse } from '../../src/schemas/request.schema.js';
import type { QueryEngine } from '../../src/types.js';
import { freshDatabase } from '../fresh-database';

// Against "cats" ([1,0]) a photo's similarity is the first number of its embedding.
// `theirs` is nearest of all and belongs to somebody else.
const DDL = `
  CREATE EXTENSION vector;
  CREATE TABLE photos (id text PRIMARY KEY, person text NOT NULL, album text NOT NULL, embedding vector(2), caption vector(2) DEFAULT '[1,1]', colours vector(3));
  INSERT INTO photos (id, person, album, embedding, colours) VALUES
    ('far', 'me', 'b', '[0.28,0.96]', '[1,0,0]'),
    ('near', 'me', 'b', '[0.936,0.352]', '[0,1,0]'),
    ('nearest', 'me', 'a', '[0.96,0.28]', '[0,0,1]'),
    ('zeros', 'me', 'a', '[0,0]', NULL),
    ('unread', 'me', 'a', NULL, NULL),
    ('theirs', 'them', 'a', '[1,0]', '[1,0,0]');
`;

const VECTORS: Record<string, number[]> = { cats: [1, 0], dogs: [0, 1] };
const embedded: string[] = [];
const embed = async (text: string, dimensions?: number): Promise<number[]> => {
  embedded.push(text);
  return dimensions === 3 ? [1, 0, 0] : (VECTORS[text] ?? [0, 0]);
};

const db = freshDatabase({ extensions: { vector } });
const cache = createMemoryCache();
let engine: QueryEngine;

beforeAll(async () => {
  await db.exec(DDL);
  engine = createQueryEngine({
    adapter: createPostgresAdapter({ pool: createPglitePool(db) }),
    cache,
    embed,
    scope: { default: 'deny', entities: { photos: { read: [{ match: 'person', to: 'me' }] } } },
  });
  await engine.introspect();
});

afterAll(async () => {
  await engine.rows.stop();
  await db.close();
});

const answer = async (dsl: Query, context: Record<string, unknown> = { q: 'cats' }): Promise<QueryResponse> => {
  embedded.length = 0;
  await cache.set('photos/search', { kind: 'ok', dsl: QuerySchema.parse(dsl), createdAt: Date.now(), protected: true });
  return engine.execute({ fingerprint: 'photos/search', context }, { scope: { me: 'me', interest: 'cats' } });
};

const about = (key: string, minScore = 0, field = 'photos.embedding'): Filter => ({ semantic: { field, query: { $context: key }, minScore } });
const nearness = { nearness: { similarity: 'photos.embedding' } };
const nearestFirst = { field: 'nearness', dir: 'desc' } as const;

describe('a similarity in compute', () => {
  it('answers how near each row is to the text of the semantic filter, which is embedded once', async () => {
    const { result } = await answer({ from: ['photos'], fields: ['photos.id'], compute: nearness, filter: { and: [about('q', 0.2), { eq: ['photos.album', 'b'] }] } });
    expect(result).toEqual([
      { id: 'near', nearness: expect.closeTo(0.936, 5) },
      { id: 'far', nearness: expect.closeTo(0.28, 5) },
    ]);
    expect(embedded).toEqual(['cats']);
  });

  it('takes the text from a filter whose text is the server\'s', async () => {
    const { result } = await answer(
      { from: ['photos'], fields: ['photos.id'], compute: nearness, filter: { semantic: { field: 'photos.embedding', query: { $scope: 'interest' } } }, limit: 1 },
      {},
    );
    expect(result).toEqual([{ id: 'nearest', nearness: expect.closeTo(0.96, 5) }]);
  });

  it('is null where there is no embedding or only zeros, and those rows come last, nearest first', async () => {
    const { result } = await answer({
      from: ['photos'],
      fields: ['photos.id'],
      compute: nearness,
      filter: { or: [about('q', 0.9), { in: ['photos.id', ['unread', 'zeros']] }] },
      sort: [nearestFirst, { field: 'photos.id', dir: 'asc' }],
    });
    expect(result).toEqual([
      { id: 'nearest', nearness: expect.closeTo(0.96, 5) },
      { id: 'near', nearness: expect.closeTo(0.936, 5) },
      { id: 'unread', nearness: null },
      { id: 'zeros', nearness: null },
    ]);
  });

  it('is null in a run that leaves its optional filter out', async () => {
    const dsl: Query = {
      from: ['photos'],
      fields: ['photos.id'],
      compute: nearness,
      filter: { optional: { key: 'q', then: about('q', 0.9) } },
      sort: [nearestFirst, { field: 'photos.id', dir: 'asc' }],
      limit: 3,
    };
    expect((await answer(dsl, {})).result).toEqual(['far', 'near', 'nearest'].map((id) => ({ id, nearness: null })));
    expect((await answer(dsl)).result).toMatchObject([{ id: 'nearest' }, { id: 'near' }, { id: 'zeros' }]);
  });

  it('leaves every other condition on the column its own text', async () => {
    const asksOfDogs = about('r', 0.9);
    const { result } = await answer(
      {
        from: ['photos'],
        fields: ['photos.id'],
        compute: { ...nearness, dog: { case: { when: [{ condition: asksOfDogs, then: 'yes' }], else: 'no' } } },
        filter: { and: [about('q', 0.2), { exists: { from: ['photos'], filter: asksOfDogs } }, { neq: ['photos.id', 'zeros'] }] },
      },
      { q: 'cats', r: 'dogs' },
    );
    expect(result).toEqual([
      { id: 'nearest', nearness: expect.closeTo(0.96, 5), dog: 'no' },
      { id: 'near', nearness: expect.closeTo(0.936, 5), dog: 'no' },
      { id: 'far', nearness: expect.closeTo(0.28, 5), dog: 'yes' },
    ]);
  });

  it('keeps apart one text asked of two columns of different sizes', async () => {
    const { result } = await answer({
      from: ['photos'],
      fields: ['photos.id'],
      compute: { colour: { similarity: 'photos.colours' } },
      filter: { and: [about('q', 0.2), about('q', 0, 'photos.colours')] },
    });
    expect(result).toEqual([
      { id: 'nearest', colour: 0 },
      { id: 'near', colour: 0 },
      { id: 'far', colour: 1 },
    ]);
  });

  it('leaves the order to the first filter, whatever the value it answers was asked with', async () => {
    const dsl: Query = {
      from: ['photos'],
      fields: ['photos.id'],
      compute: { other: { similarity: 'photos.caption' } },
      filter: { and: [about('interest', 0.2), { semantic: { field: 'photos.caption', query: { $scope: 'interest' } } }, { neq: ['photos.id', 'zeros'] }] },
    };
    const { result } = await answer(dsl, { interest: 'dogs' });
    expect(result).toMatchObject([{ id: 'far' }, { id: 'near' }, { id: 'nearest' }]);
  });

  const refused: [string, Query][] = [
    ['no semantic filter', { from: ['photos'], fields: ['photos.id'], compute: nearness }],
    ['two semantic filters on the column', { from: ['photos'], fields: ['photos.id'], compute: nearness, filter: { and: [about('q'), about('r')] } }],
    ['a semantic condition only inside another computed value', { from: ['photos'], fields: ['photos.id'], compute: { ...nearness, band: { case: { when: [{ condition: about('q'), then: 1 }], else: 0 } } } }],
    ['a similarity in an aggregate with no semantic filter', { from: ['photos'], aggregate: { best: { max: nearness.nearness } } }],
  ];
  it.each(refused)('is refused with %s', async (_what, dsl) => {
    await expect(answer(dsl, { q: 'cats', r: 'dogs' })).rejects.toMatchObject({ code: 'invalid_dsl', message: expect.stringContaining('exactly one `semantic` filter') });
  });
});

describe('an aggregate with a semantic filter', () => {
  it('counts the rows near enough', async () => {
    const { result } = await answer({ from: ['photos'], aggregate: { n: { count: '*' } }, filter: { and: [about('q', 0.9), { neq: ['photos.id', 'zeros'] }] } });
    expect(result).toEqual([{ n: 2 }]);
  });

  it('answers the nearest of each group, the nearest group first', async () => {
    const { result } = await answer({
      from: ['photos'],
      fields: ['photos.album'],
      aggregate: { nearness: { max: nearness.nearness } },
      filter: about('q', 0.2),
      groupBy: ['photos.album'],
      sort: [nearestFirst],
    });
    expect(result).toEqual([
      { album: 'a', nearness: expect.closeTo(0.96, 5) },
      { album: 'b', nearness: expect.closeTo(0.936, 5) },
    ]);
  });

  it('still orders groups nearest first where the group decides the embedding', async () => {
    const { result } = await answer({ from: ['photos'], fields: ['photos.id'], aggregate: { n: { count: '*' } }, groupBy: ['photos.id'], filter: { and: [about('q', 0.2), { neq: ['photos.id', 'zeros'] }] } });
    expect(result).toMatchObject([{ id: 'nearest' }, { id: 'near' }, { id: 'far' }]);
  });

  it('lets an entry keep only what is near the best of the caller\'s own rows', async () => {
    const { result } = await answer({
      from: [
        { as: 'found', query: { from: ['photos'], fields: ['photos.id'], compute: nearness, filter: about('q', 0.2) } },
        { as: 'best', query: { from: [{ as: 'top', query: { from: ['photos'], aggregate: { nearness: { max: nearness.nearness } }, filter: about('q', 0.2) } }], fields: ['top.nearness'], compute: { floor: { subtract: ['top.nearness', 0.04] } } } },
      ],
      fields: ['found.id'],
      filter: { gte: ['found.nearness', 'best.floor'] },
      sort: [{ field: 'found.nearness', dir: 'desc' }],
    });
    expect(result).toEqual([{ id: 'nearest' }, { id: 'near' }]);
  });
});
