import { afterEach } from 'vitest';
import { z } from 'zod';
import type { Charter } from '@niscorp/charter';
import type { ActionDefinition, FunctionDefinition } from '@niscorp/nova';
import { createPglitePool } from '@niscorp/vex/pglite';
import type { PgPool, SeedEntry, SeedMutation } from '@niscorp/vex';
import { sqlSteps } from '@niscorp/strata';
import { AGENTS_PATH } from '../src/agents';
import { createAgentsWith } from '../src/agents/feature';
import type { Agents, AgentsConfig } from '../src/agents';
import { createServer, defineApp, mintDevToken } from '../src';
import type { FunctionSession, MossServer } from '../src';
import { pristineDatabases } from './pristine-database';

const pristine = pristineDatabases();

export const plansAll: SeedEntry = { fingerprint: 'plans/all', intent: 'Every plan with its price', dsl: { from: ['plans'], fields: ['plans.id', 'plans.name', 'plans.price'], sort: [{ field: 'plans.name', dir: 'asc' }], limit: 50 } };
const secretsAll: SeedEntry = { fingerprint: 'secrets/all', intent: 'Every secret', dsl: { from: ['secrets'], fields: ['secrets.id'] } };
export const planById: SeedEntry = { fingerprint: 'plans/by-id', intent: 'One plan', shape: { id: 0, name: '', price: '', kind: '' }, mapping: { $ref: '$.result' }, dsl: { from: ['plans'], fields: ['plans.id', 'plans.name', 'plans.price', 'plans.kind'], filter: { eq: ['plans.id', { $context: 'id' }] }, limit: 1 } };
const planSet: SeedMutation = {
  fingerprint: 'plans/set',
  intent: 'Save a plan',
  mutation: { op: 'update', table: 'plans', set: { name: { $context: 'name' }, price: { $context: 'price' }, kind: { $context: 'kind' } }, where: { eq: ['plans.id', { $context: 'id' }] } },
};
const planRemove: SeedMutation = { fingerprint: 'plans/remove', intent: 'Delete a plan', mutation: { op: 'delete', table: 'plans', where: { eq: ['plans.id', { $context: 'id' }] } } };
const planAdd: SeedMutation = { fingerprint: 'plans/add', intent: 'Add a plan', mutation: { op: 'insert', table: 'plans', values: { name: { $context: 'name' }, price: { $context: 'price' }, kind: { $context: 'kind' } } } };

export const planEditor: ActionDefinition = {
  id: 'plan.edit',
  title: 'Edit plan',
  description: 'One plan: its name, its price and its kind.',
  input: z.toJSONSchema(z.object({ plan: z.string().optional().describe('The id of the plan; none, a new one.') })),
  data: { plan: '', name: '', price: '', kind: 'open', shown: true, made: {} },
  layout: {
    component: 'Card',
    props: { title: 'Plan' },
    children: [
      { component: 'Input', model: '$.name', props: { label: 'Name', maxLength: 10, tone: 'row' } },
      { component: 'Input', model: '$.price', props: { label: 'Price (€)' } },
      { component: 'Select', ref: 'kind', props: { label: 'Kind', value: '$.kind', options: [{ value: 'open', label: 'Open classes' }, { value: 'all', label: 'Everything' }] } },
      { component: 'Switch', model: '$.shown', props: { label: 'Shown', on: '$.shown' } },
      { component: 'Button', ref: 'save', props: { label: 'Save', disabled: { $if: '$.name', $then: false, $else: true } } },
    ],
  },
  endpoints: { save: { url: '/api/vex', method: 'POST', request: { fingerprint: 'plans/add', context: { name: { $ref: '$.name' }, price: { $ref: '$.price' }, kind: { $ref: '$.kind' } } }, target: 'made' } },
  triggers: [
    { event: 'ui:click', ref: 'kind', do: [{ set: 'kind', value: '@event.payload' }] },
    { event: 'ui:click', ref: 'save', do: [{ call: 'save', onSuccess: [{ pop: true }] }] },
  ],
};
export const noteEditor: ActionDefinition = {
  id: 'note.edit',
  title: 'Edit note',
  description: 'The note.',
  data: { words: '' },
  layout: { component: 'Card', children: [{ component: 'Input', model: '$.words', props: { label: 'Words' } }, { component: 'Button', ref: 'keep', props: { label: 'Keep' } }] },
  endpoints: { keep: { fn: 'note.keep' } },
  triggers: [{ event: 'ui:click', ref: 'keep', do: [{ call: 'keep' }] }],
};
export const planChange: ActionDefinition = {
  id: 'plan.change',
  title: 'Change plan',
  description: 'A plan there is.',
  input: z.toJSONSchema(z.object({ plan: z.string().describe('The id of the plan.') })),
  data: { plan: '', row: {} },
  layout: {
    component: 'Card',
    children: [
      { component: 'Input', model: '$.row.name', props: { label: 'Name' } },
      { component: 'Input', model: '$.row.price', props: { label: 'Price' } },
      { component: 'Button', ref: 'pay', props: { label: 'Everybody’s pay', picture: '/pictures/one' } },
      { component: 'Button', ref: 'save', props: { label: 'Save' } },
      { component: 'Button', ref: 'remove', props: { label: 'Delete' } },
    ],
  },
  endpoints: {
    row: { url: '/api/vex', method: 'POST', request: { fingerprint: 'plans/by-id', context: { id: { $ref: '$.plan' } } }, target: 'row' },
    save: { url: '/api/vex', method: 'POST', request: { fingerprint: 'plans/set', context: { id: { $ref: '$.plan' }, name: { $ref: '$.row.name' }, price: { $ref: '$.row.price' }, kind: { $ref: '$.row.kind' } } } },
    remove: { url: '/api/vex', method: 'POST', request: { fingerprint: 'plans/remove', context: { id: { $ref: '$.plan' } } } },
  },
  lifecycle: { mount: [{ call: 'row' }] },
  triggers: [
    { event: 'ui:click', ref: 'pay', do: [{ push: { canvas: 'main', action: 'staff.pay' } }] },
    { event: 'ui:click', ref: 'save', do: [{ call: 'save', onSuccess: [{ pop: true }] }] },
    { event: 'ui:click', ref: 'remove', do: [{ call: 'remove', onSuccess: [{ pop: true }] }] },
  ],
};
const hidden: ActionDefinition = { id: 'staff.pay', title: 'Pay', description: 'Everybody’s pay.', layout: { component: 'Card' } };

export const CLAUDE = 'https://claude.test/client';
export const BACK = 'https://claude.test/callback';
export const documents: Record<string, unknown> = {
  [CLAUDE]: { client_id: CLAUDE, client_name: 'Claude', redirect_uris: [BACK, 'http://localhost/callback'] },
  'https://other.test/client': { client_id: CLAUDE, client_name: 'Claude', redirect_uris: ['https://other.test/callback'] },
};

export type World = { server: MossServer; agents: Agents; pool: PgPool; asked: string[]; database: ReturnType<typeof pristine>; kept: { principal: string | null; words: unknown }[]; people: Record<string, readonly string[]> };
const open: World[] = [];
afterEach(async () => {
  for (const world of open.splice(0)) await world.server.close();
});

const later = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 2));
// A real database answers over a socket. PGlite answers within microtasks, which hides whatever does not wait for it.
const slow = (pool: PgPool, asked: string[]): PgPool => ({
  ...pool,
  query: async (text, values) => {
    asked.push(text);
    await later();
    return pool.query(text, values);
  },
  ...(pool.transaction === undefined
    ? {}
    : {
        transaction: (fn) =>
          pool.transaction!((tx) =>
            fn({
              query: async (text, values) => {
                asked.push(text);
                await later();
                return tx.query(text, values);
              },
            }),
          ),
      }),
});

export type Extra = {
  actions?: readonly ActionDefinition[];
  entries?: readonly (SeedEntry | SeedMutation)[];
  roles?: Charter;
  functions?: (session: FunctionSession) => FunctionDefinition[];
  db?: ReturnType<typeof pristine>;
  waitMs?: number;
  scope?: (principal: string | null) => Record<string, unknown>;
};

export const world = async (config: Partial<AgentsConfig> = {}, extra: Extra = {}): Promise<World> => {
  const kept: World['kept'] = [];
  const people: Record<string, readonly string[]> = { ada: ['owner'], bob: ['member'] };
  const agents = createAgentsWith(
    {
      name: 'Plans',
      hiddenProps: ['tone'],
      roles: (person, options) => (person.includes('owner') ? ['agent', ...(options.includes('secrets') ? ['agent-secrets'] : [])] : []),
      options: ['secrets'],
      connect: { url: 'https://plans.test', page: (request) => `/connect/${request}` },
      undo: { 'plan.edit': { made: { id: 'made.id', input: 'plan', press: ['Delete'], editor: 'plan.change' } } },
      pictureOf: async (path) => (path === '/pictures/one' ? { type: 'image/png', data: new Uint8Array([1, 2, 3]) } : undefined),
      ...config,
    },
    async (url) => {
      const document = documents[url.href];
      if (document === undefined) throw new Error('it answered 404');
      return document;
    },
    extra.waitMs,
  );
  const database = extra.db ?? pristine();
  const asked: string[] = [];
  const pool = slow(createPglitePool(database), asked);
  const app = defineApp({
    charter: {
      public: [],
      member: { actions: ['note.edit'], functions: ['note.keep'] },
      owner: { actions: ['*'], functions: ['*'], data: ['plans.*', 'secrets.*', 'moss_agent_*.read'] },
      agent: { actions: ['plan.edit', 'plan.change', 'note.edit'], functions: ['note.keep'], data: ['plans.*'] },
      'agent-secrets': { data: ['secrets.read'] },
      ...extra.roles,
    },
    identity: { resolve: async (principal) => ({ roles: [...(people[principal] ?? ['public'])], scope: {} }) },
    actions: { [planEditor.id]: planEditor, [noteEditor.id]: noteEditor, [hidden.id]: hidden, [planChange.id]: planChange, ...Object.fromEntries((extra.actions ?? []).map((action) => [action.id, action])) },
    entries: [plansAll, secretsAll, planAdd, planById, planSet, planRemove, ...(extra.entries ?? [])],
    features: [agents],
    ...(extra.scope === undefined ? {} : { scope: extra.scope }),
    pages: { connect: { path: '/connect/:request', canvases: [{ id: 'ask', initial: [] }], layout: { component: 'CanvasSlot', props: { canvasId: 'ask' } } } },
    shell: { canvases: [{ id: 'main' }], components: { Card: {}, Input: {}, Select: {}, Switch: {}, Button: {} } },
    functions: (session: FunctionSession) => [
      ...agents.functions(session),
      ...(extra.functions?.(session) ?? []),
      {
        id: 'note.keep',
        description: 'Keeps the note.',
        execute: async (data) => {
          kept.push({ principal: session.principal, words: z.looseObject({ words: z.unknown() }).parse(data).words });
        },
      },
    ],
  });
  const tables = [{ id: 'test.app', migrations: [{ description: 'the tables', steps: sqlSteps('CREATE TABLE plans (id serial PRIMARY KEY, name text NOT NULL, price text NOT NULL, kind text NOT NULL);\nCREATE TABLE secrets (id serial PRIMARY KEY);') }] }];
  const server = await createServer(app, { db: pool, pool, session: 'dev-open', migrations: 'apply', tables });
  const made = { server, agents, pool, asked, database, kept, people };
  open.push(made);
  return made;
};

export const post = (server: MossServer, key: string | undefined, body: unknown, headers: Record<string, string> = {}, path = AGENTS_PATH): Promise<Response> =>
  Promise.resolve(server.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...(key === undefined ? {} : { authorization: `Bearer ${key}` }), ...headers }, body: JSON.stringify(body) }));

const Result = z.object({ result: z.object({ content: z.array(z.object({ text: z.string() })), isError: z.boolean().optional() }) });
export type Call = (name: string, input?: Record<string, unknown>) => Promise<{ text: string; failed: boolean }>;
export const screenIn = (text: string): string | undefined => /^Screen (\w+)$/m.exec(text)?.[1];
// Says the screen it was last shown with each fill and press, as a client does.
export const caller = (server: MossServer, key: string): Call => {
  let screen = '';
  return async (name, input = {}) => {
    const given = name === 'fill' || name === 'press' ? { screen, ...input } : input;
    const answered = await post(server, key, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: given } });
    const { result } = Result.parse(await answered.json());
    const text = result.content.map((part) => part.text).join('\n');
    screen = screenIn(text) ?? screen;
    return { text, failed: result.isError === true };
  };
};
export const numberOf = (screen: string, label: string): number => Number(new RegExp(`\\[(\\d+)\\] \\w+ "${label.replace(/[()]/g, '\\$&')}"`).exec(screen)?.[1]);

export const functionsOf = (agents: Agents, principal: string | null, actor?: string) => async (id: string, data: Record<string, unknown> = {}): Promise<unknown> => {
  const found = agents.functions({ principal, ...(actor === undefined ? {} : { actor }) }).find((one) => one.id === id);
  if (found === undefined) throw new Error(`no function ${id}`);
  return found.execute(data, new AbortController().signal);
};
