import { describe, it, expect, vi } from 'vitest';
import { serve as listen } from '@hono/node-server';
import type { Sequence } from '@niscorp/strata';
import { createPglitePool } from '@niscorp/vex/pglite';
import { VEX_LIVE_ENV } from '@niscorp/vex/hono';
import { mintDevToken } from '../src/identity';
import { defineApp } from '../src/manifest';
import type { NiscRuntime } from '../src/runtime';
import { createServer } from '../src/server';
import { pristineDatabases } from './pristine-database';

const freshDatabase = pristineDatabases();
const NOTES: Sequence = {
  id: 'test.notes',
  migrations: [{ description: 'notes', steps: [{ kind: 'sql', sql: 'CREATE TABLE notes (id integer PRIMARY KEY)' }, { kind: 'sql', sql: 'INSERT INTO notes VALUES (7)' }] }],
};

const boot = async (runtime: Partial<NiscRuntime> = {}) => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const pool = createPglitePool(freshDatabase());
  const app = defineApp({
    charter: { public: [], member: { data: ['notes.read'], actions: ['notes'], functions: ['ask'] } },
    assignments: { ada: ['member'] },
    actions: {
      notes: {
        id: 'notes',
        layout: { component: 'Box', props: { shown: '$.shown.0.id', asked: '$.asked.0.id' } },
        data: { shown: null, asked: null },
        endpoints: {
          load: { url: '/api/vex', method: 'POST', request: { fingerprint: 'notes/all', context: {} }, target: 'shown' },
          ask: { fn: 'ask', target: 'asked' },
        },
        lifecycle: { mount: [{ call: 'load' }, { call: 'ask' }] },
      },
    },
    functions: (session) => [
      {
        id: 'ask',
        description: 'Reads the notes as the caller.',
        execute: async () => (await session.wire('/api/some/vex', { method: 'POST', body: JSON.stringify({ fingerprint: 'notes/all', context: {} }) })).json(),
      },
    ],
    shell: { canvases: [{ id: 'main', initial: ['notes'] }], layout: { component: 'Box' }, components: { Box: { meta: {} } } },
    resources: { some: ['notes'] },
    entries: [{ fingerprint: 'notes/all', dsl: { from: ['notes'], fields: ['notes.id'] } }],
  });
  const server = await createServer(app, { pool, db: pool, session: 'dev-open', migrations: 'apply', tables: [NOTES], ...runtime });
  vi.restoreAllMocks();
  return server;
};

const ask = { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${mintDevToken('ada')}` }, body: JSON.stringify({ fingerprint: 'notes/all', context: {} }) };

const drawn = async (server: Awaited<ReturnType<typeof boot>>): Promise<string> => JSON.stringify(await server.shells?.snapshot(mintDevToken('ada'), 'ada', { waitMs: 3000 }));

describe('the vex routes and the network', () => {
  it('answer whoever is signed in, unless the app says otherwise', async () => {
    const server = await boot();
    for (const path of ['/api/vex', '/api/some/vex']) expect(await (await server.request(path, ask)).json()).toMatchObject({ result: [{ id: 7 }] });
    await server.close();
  });

  it('with `vexOverNetwork: false`, answer 404 to a request from outside, whatever its method', async () => {
    const server = await boot({ vexOverNetwork: false });
    for (const path of ['/api/vex', '/api/some/vex']) {
      expect((await server.request(path, ask)).status).toBe(404);
      for (const method of ['GET', 'PATCH', 'DELETE']) expect((await server.request(path, { method, headers: ask.headers })).status).toBe(404);
    }
    // An env a host makes, one with a follower in it too, is not one the server made.
    expect((await server.request('/api/vex', ask, { [VEX_LIVE_ENV]: { signal: new AbortController().signal, onChange: () => undefined } })).status).toBe(404);
    const port = await new Promise<number>((resolve) => {
      listen({ fetch: server.fetch, port: 0 }, (info) => resolve(info.port)).unref();
    });
    expect((await fetch(`http://127.0.0.1:${port}/api/vex`, ask)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/api/%76ex`, ask)).status).toBe(404);
    await server.close();
  });

  it.each([[true], [false]])('a screen and a function read as before with it %s', async (vexOverNetwork) => {
    const server = await boot({ vexOverNetwork });
    const screen = await drawn(server);
    expect(screen).toMatch(/"shown":"?7/);
    expect(screen).toMatch(/"asked":"?7/);
    await server.close();
  });

  it('is `true` or `false`, or refuses the boot', async () => {
    const odd: Partial<NiscRuntime> = JSON.parse('{"vexOverNetwork":"no"}');
    await expect(boot(odd)).rejects.toThrow('runtime.vexOverNetwork');
  });
});
