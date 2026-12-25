import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ActionDefinition } from '@niscorp/nova';
import { createPglitePool } from '@niscorp/vex/pglite';
import { AGENTS_PATH, createAgents } from '../src/agents';
import { createServer, defineApp, mintDevToken } from '../src';
import type { MossServer } from '../src';
import { pristineDatabases } from './pristine-database';

// The example of DOCS.md, "Turning it on", as an app: what is asserted of the text keeps the two the same.
const pristine = pristineDatabases();
const said = { set: 'error', value: '{{@error.message}}' };
const connectAction: ActionDefinition = {
  id: 'assistant.connect',
  title: 'Connect an assistant',
  input: z.toJSONSchema(z.object({ request: z.string().describe('What the assistant asked, from the address.') })),
  data: { request: '', asks: { name: '', host: '', goesTo: '', local: false }, answer: { to: '' }, error: '' },
  layout: {
    component: 'Card',
    children: [
      { component: 'Text', children: 'Connect {{$.asks.name}}?' },
      { component: 'Text', children: 'The answer goes to {{$.asks.goesTo}}.' },
      { component: 'Text', children: '{{$.error}}' },
      { component: 'Leave', props: { to: '$.answer.to' } },
    ],
  },
  endpoints: { asks: { fn: 'agents.request', target: 'asks' }, allow: { fn: 'agents.allow', target: 'answer' }, refuse: { fn: 'agents.refuse', target: 'answer' } },
  lifecycle: { mount: [{ call: 'asks', onError: [said] }] },
  triggers: [
    { event: 'ui:click', ref: 'allow', do: [{ call: 'allow', onError: [said] }] },
    { event: 'ui:click', ref: 'refuse', do: [{ call: 'refuse', onError: [said] }] },
  ],
};
const signin: ActionDefinition = { id: 'signin.form', title: 'Sign in', layout: { component: 'Card' } };

const servers: MossServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

const appWith = (roles: (person: readonly string[]) => readonly string[]) => {
  const agents = createAgents({ name: 'Studio', roles, connect: { url: 'https://app.example.com', page: (request) => `/connect/${request}` } });
  const app = defineApp({
    charter: {
      public: { actions: ['signin.form'] },
      owner: { actions: ['assistant.connect'], functions: ['agents.*'] },
      assistant: { actions: [] },
    },
    wearable: [['public'], ['owner'], ['assistant']],
    assignments: { ada: ['owner'] },
    features: [agents],
    functions: (session) => agents.functions(session),
    shell: { canvases: [{ id: 'main' }], components: { Card: {}, Text: {}, Leave: {} } },
    pages: {
      connect: {
        path: '/connect/:request',
        params: 'ask',
        canvases: [{ id: 'ask', initial: ['assistant.connect', 'signin.form'] }],
        layout: { component: 'CanvasSlot', props: { canvasId: 'ask' } },
      },
    },
    actions: { [connectAction.id]: connectAction, [signin.id]: signin },
  });
  return { app, agents };
};
const serve = async (roles: (person: readonly string[]) => readonly string[], db = pristine()) => {
  const pool = createPglitePool(db);
  const { app, agents } = appWith(roles);
  const server = await createServer(app, { db: pool, pool, session: 'dev-open', migrations: 'apply' });
  servers.push(server);
  return { server, agents, db };
};

const REDIRECT = 'http://localhost:1455/back';
const VERIFIER = 'v'.repeat(50);
const pageOf = async (server: MossServer): Promise<string> => {
  const registered = await server.request('/api/agents/register', { method: 'POST', body: JSON.stringify({ client_name: 'Codex', redirect_uris: [REDIRECT] }) });
  const { client_id } = z.object({ client_id: z.string() }).parse(await registered.json());
  const query = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: createHash('sha256').update(VERIFIER).digest('base64url'), code_challenge_method: 'S256' });
  const to = (await server.request(`/api/agents/authorize?${query.toString()}`)).headers.get('location') ?? '';
  return new URL(to).pathname;
};

describe('the example of the docs', () => {
  it('asks the owner on its page, and whoever is not signed in to sign in', async () => {
    const { server } = await serve((person) => (person.includes('owner') ? ['assistant'] : []));
    const path = await pageOf(server);
    const found = server.page(path);
    const drawn = async (who: string | null): Promise<string> => JSON.stringify((await found?.host.snapshot(who === null ? null : mintDevToken(who), who, { inputs: found.inputs, waitMs: 2000 }))?.trees);
    expect(await drawn(null)).toContain('signin.form');
    const asked = await drawn('ada');
    expect(asked).toContain('Connect Codex?');
    expect(asked).toContain('localhost:1455');
    const session = await found?.host.session(mintDevToken('ada'), 'ada', { inputs: found.inputs, waitMs: 2000 });
    session?.dispatch('ask', { type: 'ui:click', ref: 'allow' });
    await expect.poll(() => JSON.stringify(session?.shell.getState().canvases['ask']?.active?.id === undefined ? '' : session.shell.getRuntime(session.shell.getState().canvases['ask']?.active?.id ?? '')?.getData())).toContain(`${REDIRECT}?code=agc_`);
    expect(AGENTS_PATH).toBe('/api/agents/mcp');
    expect([path, '//connect/x', '/connect//x', '/', '/other'].map((one) => server.neverFramed?.(one))).toEqual([true, true, true, false, false]);
  });

  it('is turned off by answering no roles, and taken out by keeping its sequence', async () => {
    const { server, agents, db } = await serve((person) => (person.includes('owner') ? ['assistant'] : []));
    const { key } = await agents.connect({ person: 'ada', name: 'Trying' });
    const list = (to: MossServer) => to.request(AGENTS_PATH, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect((await list(server)).status).toBe(200);
    const off = await serve(() => [], db);
    expect((await list(off.server)).status).toBe(403);
    const without = defineApp({ charter: { public: [] }, actions: {}, shell: { canvases: [{ id: 'main' }] } });
    const pool = createPglitePool(db);
    await expect(createServer(without, { db: pool, pool, session: 'dev-open', migrations: 'apply' })).rejects.toThrow('nisc.moss.agents');
    servers.push(await createServer(without, { db: pool, pool, session: 'dev-open', migrations: 'apply', tables: [...(agents.tables?.sequences ?? [])] }));
  });

  it('does not start where the page it names is none of the app’s', async () => {
    const agents = createAgents({ name: 'Studio', roles: () => [], connect: { url: 'https://app.example.com', page: (request) => `/connect/${request}` } });
    const pool = createPglitePool(pristine());
    const app = defineApp({ charter: { public: [] }, actions: {}, features: [agents], shell: { canvases: [{ id: 'main' }] } });
    await expect(createServer(app, { db: pool, pool, session: 'dev-open', migrations: 'apply' })).rejects.toThrow('no page of the app');
  });

  it('is what the docs say', () => {
    const docs = readFileSync(new URL('../DOCS.md', import.meta.url), 'utf8');
    for (const line of ["path: '/connect/:request',", "params: 'ask',", "canvases: [{ id: 'ask', initial: ['assistant.connect', 'signin.form'] }],", "asks: { fn: 'agents.request', target: 'asks' },", "wearable: [['public'], ['owner'], ['assistant']],", "roles: () => []"]) expect(docs).toContain(line);
  });
});
