import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { createScopePolicy } from '@niscorp/vex';
import type { ExecuteRecord, ScopePolicy, SeedMutation, WriteEvent } from '@niscorp/vex';
import { createVexRoutes } from '../src/data/routes';
import { createWriteNotifier } from '../src/data/writes';
import type { WriteRequest } from '../src/data/writes';
import { engineDouble, entriesDouble } from './data-double';

type Env = { Variables: { role: string } };

const POLICIES: Readonly<Record<string, ScopePolicy>> = {
  reader: createScopePolicy(new Set(['notes.read', 'tags.read'])),
  writer: createScopePolicy(new Set(['notes.read', 'notes.write.insert'])),
};
const NOTHING = createScopePolicy(new Set());

const world = async (resources: Record<string, readonly string[] | { entities: readonly string[] }> = { notes: ['notes'] }) => {
  const double = await engineDouble();
  const writes = createWriteNotifier();
  const heard: { event: WriteEvent; request: WriteRequest }[] = [];
  writes.subscribe((event, request) => heard.push({ event, request }));
  const reaches: string[] = [];
  const records: ExecuteRecord[] = [];

  const server = new Hono<Env>();
  server.use('*', async (c, next) => {
    c.set('role', c.req.header('x-test-role') ?? 'nobody');
    return next();
  });
  server.route(
    '/',
    createVexRoutes<Env>({
      engine: double.engine,
      db: double.db,
      resources,
      scope: (c) => ({ userId: `usr_${c.get('role')}` }),
      policy: (c) => POLICIES[c.get('role')] ?? NOTHING,
      policyAtReach: (c, reach) => {
        reaches.push(reach);
        return POLICIES[c.get('role')] ?? NOTHING;
      },
      onExecute: (record) => records.push(record),
      writes,
    }),
  );

  const post = (path: string, role: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
    Promise.resolve(server.request(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-role': role, ...headers }, body: JSON.stringify(body) }));
  return { ...double, server, post, heard, reaches, records };
};

const errorOf = async (response: Response): Promise<unknown> => {
  const body: unknown = await response.json();
  return body !== null && typeof body === 'object' && 'error' in body ? body.error : undefined;
};

const entitiesOf = async (response: Response): Promise<string[]> => {
  const body: unknown = await response.json();
  if (body === null || typeof body !== 'object' || !('entities' in body) || !Array.isArray(body.entities)) return [];
  return body.entities.map((entity: unknown) => (entity !== null && typeof entity === 'object' && 'name' in entity ? String(entity.name) : ''));
};

describe('the vex surfaces', () => {
  it('replay a seeded read under the policy the caller says this request has', async () => {
    const { post } = await world();
    const granted = await post('/api/vex', 'reader', { fingerprint: 'notes/all', context: {} });
    expect(granted.status).toBe(200);
    expect(await granted.json()).toMatchObject({ result: [{ id: 1, body: 'first' }] });
    const refused = await post('/api/vex', 'nobody', { fingerprint: 'notes/all', context: {} });
    expect(await errorOf(refused)).toBe('scope_denied');
  });

  it('are locked: a query that is not a seeded entry is not run, and no entry is managed', async () => {
    const { post, server, read } = await world();
    const authored = await post('/api/vex', 'reader', { intent: 'every note there is', shape: { notes: [{ body: 'string' }] }, context: {} });
    expect(await errorOf(authored)).toBe('locked');
    expect(read).toHaveLength(0);
    const managed = await server.request('/api/vex', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', 'x-test-role': 'reader' },
      body: JSON.stringify({ fingerprint: 'notes/all' }),
    });
    expect(await errorOf(managed)).toBe('locked');
    expect((await post('/api/vex', 'reader', { fingerprint: 'notes/all', context: {} })).status).toBe(200);
  });

  it('serve one surface for each resource, over its entities only', async () => {
    const { server } = await world({ notes: ['notes'], labels: { entities: ['tags'] } });
    const as = { headers: { 'x-test-role': 'reader' } };
    expect(await entitiesOf(await server.request('/api/notes/vex', as))).toEqual(['notes']);
    expect(await entitiesOf(await server.request('/api/labels/vex', as))).toEqual(['tags']);
    expect((await server.request('/api/other/vex', as)).status).toBe(404);
  });

  it('serve an entry that demands a reach at that reach', async () => {
    const { post, reaches } = await world();
    expect((await post('/api/vex', 'reader', { fingerprint: 'notes/mine', context: {} })).status).toBe(200);
    expect(reaches).toEqual(['personal']);
  });

  it('report each execution, with the scope the caller said this request carries', async () => {
    const { post, records } = await world();
    await post('/api/notes/vex', 'reader', { fingerprint: 'notes/all', context: {} });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ kind: 'query', status: 'ok', fingerprint: 'notes/all', scope: { userId: 'usr_reader' } });
  });

  it('replay a seeded write and report it on the lane, once, with the scope of the request', async () => {
    const { post, written, heard } = await world();
    const response = await post('/api/notes/vex', 'writer', { fingerprint: 'notes/add', context: { body: 'hello' } });
    expect(response.status).toBe(200);
    expect(written).toHaveLength(1);
    expect(heard).toHaveLength(1);
    expect(heard[0]?.event).toMatchObject({
      fingerprint: 'notes/add',
      writes: [{ table: 'notes', op: 'insert', rows: [{ id: 7, body: 'written' }] }],
      scope: { userId: 'usr_writer' },
    });
  });

  it('a write that is refused is not reported', async () => {
    const { post, written, heard } = await world();
    expect(await errorOf(await post('/api/vex', 'reader', { fingerprint: 'notes/add', context: { body: 'hello' } }))).toBe('scope_denied');
    expect(written).toHaveLength(0);
    expect(heard).toHaveLength(0);
  });

  it('a write is told with what its request said in its headers, asked by name', async () => {
    const { post, heard } = await world();
    await post('/api/vex', 'writer', { fingerprint: 'notes/add', context: { body: 'hello' } }, { 'x-of-a-feature': 'f_1', 'x-another': '' });
    expect(heard[0]?.request.header('x-of-a-feature')).toBe('f_1');
    expect(heard[0]?.request.header('X-Of-A-Feature')).toBe('f_1');
    expect(heard[0]?.request.header('x-another')).toBe('');
    expect(heard[0]?.request.header('x-never-sent')).toBeUndefined();
    expect(heard[0]?.request.header('content-type')).toBe('application/json');
  });

  it('…but never with the credential the request carried: who wrote is the scope of the write', async () => {
    const { post, heard } = await world();
    await post('/api/vex', 'writer', { fingerprint: 'notes/add', context: { body: 'hello' } }, { authorization: 'Bearer the-session', cookie: 'nisc.token=the-session' });
    for (const name of ['authorization', 'Authorization', 'AUTHORIZATION', 'cookie', 'Cookie']) expect([name, heard[0]?.request.header(name)]).toEqual([name, undefined]);
    expect(heard[0]?.event.scope).toEqual({ userId: 'usr_writer' });
  });
});

describe('what a write on the vex surfaces answers', () => {
  const STUDIO: ScopePolicy = { default: 'deny', entities: { notes: { read: [{ match: 'studio_id', to: 'userId' }], delete: [] } } };

  const dropNote = async (answerReadableRows: boolean | undefined) => {
    const double = await engineDouble();
    double.askFirst(await entriesDouble([{ fingerprint: 'notes/drop', mutation: { op: 'delete', table: 'notes', where: { eq: ['notes.id', { $context: 'id' }] } } }]));
    const server = createVexRoutes({
      engine: double.engine,
      db: double.db,
      scope: () => ({ userId: 'usr_writer' }),
      policy: () => STUDIO,
      policyAtReach: () => STUDIO,
      writes: createWriteNotifier(),
      ...(answerReadableRows !== undefined ? { answerReadableRows } : {}),
    });
    const response = await server.request('/api/vex', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fingerprint: 'notes/drop', context: { id: 7 } }) });
    return { body: await response.json(), sql: double.written.map((write) => write.sql) };
  };

  it('is every row it wrote, as before, unless the app asks otherwise', async () => {
    const { body, sql } = await dropNote(undefined);
    expect(body).toEqual({ result: { id: 7, body: 'written' } });
    expect(sql).toEqual(['DELETE FROM notes WHERE notes.id = $1 RETURNING *, pg_current_xact_id()::text AS "vex:transaction"']);
  });

  it('is only the rows the read rules show, with answerReadableRows', async () => {
    const { body, sql } = await dropNote(true);
    expect(sql).toEqual(['DELETE FROM notes WHERE notes.id = $1 RETURNING *, pg_current_xact_id()::text AS "vex:transaction", (studio_id = $2) AS "vex:readable"']);
    expect(body).toEqual({ result: [] });
  });
});

describe('a write on the vex surfaces that would move a row out of its update rule', () => {
  const STUDIO: ScopePolicy = { default: 'deny', entities: { notes: { read: [], update: [{ match: 'studio_id', to: 'userId' }] } } };
  const MOVE: SeedMutation = { fingerprint: 'notes/move', mutation: { op: 'update', table: 'notes', set: { studio_id: { $context: 'studio' } }, where: { eq: ['notes.id', { $context: 'id' }] } } };

  const moveNote = async (checkMovedRows: boolean | undefined) => {
    const double = await engineDouble();
    double.askFirst(await entriesDouble([MOVE]));
    const server = createVexRoutes({
      engine: double.engine,
      db: double.db,
      scope: () => ({ userId: 'usr_writer' }),
      policy: () => STUDIO,
      policyAtReach: () => STUDIO,
      writes: createWriteNotifier(),
      ...(checkMovedRows !== undefined ? { checkMovedRows } : {}),
    });
    const response = await server.request('/api/vex', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fingerprint: 'notes/move', context: { id: 7, studio: 'elsewhere' } }) });
    return { body: await response.json(), sql: double.written.map((write) => write.sql) };
  };

  it('is checked first, by default', async () => {
    const { sql } = await moveNote(undefined);
    expect(sql[0]).toMatch(/^SELECT /);
  });

  it('runs as the update alone with checkMovedRows: false', async () => {
    const { body, sql } = await moveNote(false);
    expect(sql).toEqual(['UPDATE notes SET studio_id = $1 WHERE (notes.id = $2 AND notes.studio_id = $3) RETURNING *, pg_current_xact_id()::text AS "vex:transaction"']);
    expect(body).toEqual({ result: { id: 7, body: 'written' } });
  });
});
