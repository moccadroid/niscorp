import { describe, it, expect, vi } from 'vitest';
import { serve as listen } from '@hono/node-server';
import { Hono } from 'hono';
import type { Sequence } from '@niscorp/strata';
import { createPglitePool } from '@niscorp/vex/pglite';
import { defineApp } from '../src/manifest';
import type { NiscRuntime } from '../src/runtime';
import { createServer } from '../src/server';
import { createInternalWire } from '../src/server/hosts';
import { pristineDatabases } from './pristine-database';

const freshDatabase = pristineDatabases();

const NOTES: Sequence = { id: 'test.notes', migrations: [{ description: 'notes', steps: [{ kind: 'sql', sql: 'CREATE TABLE notes (id integer PRIMARY KEY)' }] }] };

const boot = async (runtime: Partial<NiscRuntime> = {}) => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const pool = createPglitePool(freshDatabase());
  const app = defineApp({
    charter: { public: { data: ['notes.read'] } },
    actions: {},
    resources: { some: ['notes'] },
    entries: [{ fingerprint: 'count', dsl: { from: ['notes'], fields: ['notes.id'] } }],
  });
  const server = await createServer(app, { pool, db: pool, session: 'dev-open', migrations: 'apply', tables: [NOTES], ...runtime });
  server.post('/api/upload', async (c) => c.json({ bytes: (await c.req.arrayBuffer()).byteLength }));
  vi.restoreAllMocks();
  return server;
};

const asking = (bytes: number): string => {
  const empty = JSON.stringify({ fingerprint: 'count', context: { pad: '' } });
  return JSON.stringify({ fingerprint: 'count', context: { pad: 'x'.repeat(bytes - empty.length) } });
};
const post = (body: string) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body });

const MIB = 1024 * 1024;

describe('the largest body a request to the vex routes may send', () => {
  it('is 1 MiB on both routes: one at it is answered, one over it is 413', async () => {
    const server = await boot();
    for (const path of ['/api/vex', '/api/some/vex']) {
      expect((await server.request(path, post(asking(MIB)))).status).toBe(200);
      const refused = await server.request(path, post(asking(MIB + 1)));
      expect(refused.status).toBe(413);
      expect(await refused.json()).toMatchObject({ error: 'request_too_large' });
    }
    await server.close();
  });

  it('is what `vexMaxRequestBytes` says, and `Infinity` is no limit', async () => {
    const small = await boot({ vexMaxRequestBytes: 200 });
    expect((await small.request('/api/vex', post(asking(200)))).status).toBe(200);
    expect((await small.request('/api/vex', post(asking(201)))).status).toBe(413);
    await small.close();
    const open = await boot({ vexMaxRequestBytes: Infinity });
    expect((await open.request('/api/vex', post(asking(2 * MIB)))).status).toBe(200);
    await open.close();
  });

  it.each([0, -1, 1.5, Number.NaN])('%s refuses the boot', async (vexMaxRequestBytes) => {
    await expect(boot({ vexMaxRequestBytes })).rejects.toThrow('runtime.vexMaxRequestBytes');
  });

  it('is not over a route of the app’s own, nor over what the server asks itself', async () => {
    const server = await boot();
    expect(await (await server.request('/api/upload', post('x'.repeat(2 * MIB)))).json()).toEqual({ bytes: 2 * MIB });
    const inside = createInternalWire(server)(null);
    expect((await inside('/api/vex', post(asking(2 * MIB)))).status).toBe(200);
    await server.close();
  });

  it('leaves a body that middleware in front of the server has read as it was', async () => {
    const server = await boot();
    const host = new Hono();
    host.use('*', async (c, next) => {
      await c.req.json();
      await next();
    });
    host.route('/', server);
    expect((await host.request('/api/vex', post(asking(1000)))).status).toBe(200);
    await server.close();
  });

  it('holds over the network, whether or not the request says its length', async () => {
    const server = await boot();
    const port = await new Promise<number>((resolve) => {
      const http = listen({ fetch: server.fetch, port: 0 }, (info) => resolve(info.port));
      http.unref();
    });
    const chunked: RequestInit & { duplex: 'half' } = { ...post(''), body: new Blob([asking(3 * MIB)]).stream(), duplex: 'half' };
    expect((await fetch(`http://127.0.0.1:${port}/api/vex`, post(asking(1000)))).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/api/vex`, post(asking(3 * MIB)))).status).toBe(413);
    expect((await fetch(`http://127.0.0.1:${port}/api/vex`, chunked)).status).toBe(413);
    await server.close();
  });
});
