import { z } from 'zod';
import type { ActionDefinition, LayoutNode } from '@niscorp/nova';
import type { SeedEntry, SeedMutation } from '@niscorp/vex';
import { mintDevToken } from '../src';
import type { AgentsConfig } from '../src/agents';
import { caller, functionsOf, noteEditor, planById, planChange, planEditor, plansAll, post, world } from './agents-world';
import type { Call, Extra, World } from './agents-world';

export const setKind: SeedMutation = { fingerprint: 'plans/kind', intent: 'Set the kind', mutation: { op: 'update', table: 'plans', set: { kind: { $context: 'kind' } }, where: { eq: ['plans.id', { $context: 'id' }] } } };
export const setPrice: SeedMutation = { fingerprint: 'plans/price', intent: 'Set the price', mutation: { op: 'update', table: 'plans', set: { price: { $context: 'price' } }, where: { eq: ['plans.id', { $context: 'id' }] } } };
export const plansLive: SeedEntry = { ...plansAll, fingerprint: 'plans/live', refresh: 'reactive', shape: [{ id: 0, name: '', price: '' }], mapping: { $ref: '$.result' } };
export const planLive: SeedEntry = { ...planById, fingerprint: 'plans/live-one', refresh: 'reactive' };

export const vex = (fingerprint: string, context: Record<string, unknown> = {}) => ({ url: '/api/vex', method: 'POST' as const, request: { fingerprint, context } });
export const ref = (path: string) => ({ $ref: path });
export const button = (label: string, on: string, value?: unknown): LayoutNode => ({ component: 'Button', ref: on, props: { label, ...(value === undefined ? {} : { value }) } });
export const input = (label: string, model: string): LayoutNode => ({ component: 'Input', model, props: { label } });
export const whichPlan = z.toJSONSchema(z.object({ plan: z.string() }));

export const auto: ActionDefinition = {
  id: 'auto',
  title: 'Auto',
  input: whichPlan,
  data: { plan: '', row: {} },
  layout: {
    component: 'Card',
    children: [
      input('Name', '$.row.name'),
      { component: 'Select', ref: 'kind', props: { label: 'Kind', value: '$.row.kind', options: ['open', 'all', 'refused'] } },
      { component: 'Select', ref: 'price', props: { label: 'Tier', value: '$.row.price', options: ['100', '150', '200'] } },
      button('Save', 'save'),
    ],
  },
  endpoints: {
    row: { ...vex('plans/by-id', { id: ref('$.plan') }), target: 'row' },
    kind: vex('plans/kind', { id: ref('$.plan'), kind: ref('$.row.kind') }),
    price: vex('plans/price', { id: ref('$.plan'), price: ref('$.row.price') }),
    save: vex('plans/set', { id: ref('$.plan'), name: ref('$.row.name'), price: ref('$.row.price'), kind: ref('$.row.kind') }),
  },
  lifecycle: { mount: [{ call: 'row' }] },
  triggers: [
    { event: 'ui:click', ref: 'kind', do: [{ set: 'row.kind', value: '@event.payload' }, { call: 'kind' }] },
    { event: 'ui:click', ref: 'price', do: [{ set: 'row.price', value: '@event.payload' }, { call: 'price' }] },
    { event: 'ui:click', ref: 'save', do: [{ call: 'save' }] },
  ],
};
export const listOf = (id: string, inside: LayoutNode[]): ActionDefinition => ({
  id,
  title: id,
  data: { rows: [] },
  layout: { component: 'Card', children: [{ for: '$.rows', as: 'row', key: 'id', do: { component: 'Card', props: { title: '$row.name' }, children: inside } }] },
  endpoints: { rows: { ...vex('plans/live'), target: 'rows' }, remove: vex('plans/remove', { id: ref('$.gone') }), keep: vex('plans/price', { id: ref('$.keep.id'), price: ref('$.keep.price') }) },
  lifecycle: { mount: [{ call: 'rows' }] },
  triggers: [
    { event: 'ui:click', ref: 'remove', do: [{ set: 'gone', value: '@event.payload' }, { call: 'remove', onSuccess: [{ call: 'rows' }] }] },
    { event: 'ui:click', ref: 'keep', do: [{ set: 'keep', value: '@event.payload' }, { call: 'keep', onSuccess: [{ call: 'rows' }] }] },
  ],
});
export const list = listOf('list', [input('Price', '$row.price'), button('Delete', 'remove', '$row.id')]);
export const priced = (price: string): unknown => ({ id: '$row.id', price });
export const shelf = listOf('shelf', [button('Price', 'none', '$row.price'), button('Archive', 'keep', priced('0')), button('Restore', 'keep', priced('100'))]);
export const live: ActionDefinition = { ...planChange, id: 'live', title: 'Live', endpoints: { ...planChange.endpoints, row: { ...vex('plans/live-one', { id: ref('$.plan') }), target: 'row' } } };
export const stays: ActionDefinition = {
  ...planEditor,
  id: 'stays',
  title: 'Stays',
  layout: { component: 'Card', children: [input('Name', '$.name'), input('Price', '$.price'), { if: '$.made.id', then: button('Save', 'again'), else: button('Save', 'save') }] },
  endpoints: { ...planEditor.endpoints, again: vex('plans/set', { id: ref('$.made.id'), name: ref('$.name'), price: ref('$.price'), kind: ref('$.kind') }) },
  triggers: [
    { event: 'ui:click', ref: 'save', do: [{ call: 'save' }] },
    { event: 'ui:click', ref: 'again', do: [{ call: 'again' }] },
  ],
};
export const asksFirst: ActionDefinition = { ...planChange, id: 'asks', title: 'Asks', triggers: [{ event: 'ui:click', ref: 'remove', do: [{ push: { action: 'sure' } }] }, { message: 'sure', do: [{ call: 'remove' }] }] };
export const sure: ActionDefinition = { id: 'sure', title: 'Sure?', layout: button('Yes', 'yes'), triggers: [{ event: 'ui:click', ref: 'yes', do: [{ emit: { channel: 'sure' } }, { pop: true }] }] };
export const slow: ActionDefinition = { ...noteEditor, id: 'slow', title: 'Slow', endpoints: { keep: { fn: 'slow.keep' } } };
export const timed: ActionDefinition = { ...slow, id: 'timed', title: 'Timed', endpoints: { keep: { fn: 'slow.keep', timeoutMs: 60 } } };
export const payEditor: ActionDefinition = { ...noteEditor, id: 'pay', title: 'Pay', endpoints: { keep: { fn: 'pay.keep' } } };
export const broken: ActionDefinition = { ...noteEditor, id: 'broken', title: 'Broken', endpoints: { keep: { fn: 'broken.keep' } } };
export const typed: ActionDefinition = { id: 'typed', title: 'Typed', data: { path: '', words: 'hunter2' }, layout: { component: 'Card', children: [input('Path', '$.path'), { component: 'Input', model: '$.words', props: { label: 'Password', type: 'password' } }, button('Keep', 'keep')] }, endpoints: { keep: { fn: 'note.keep' } }, triggers: [{ event: 'ui:click', ref: 'keep', do: [{ call: 'keep' }] }] };

export const paid: unknown[] = [];
export const slowFor = { ms: 0 };
export const extra: Extra = {
  waitMs: 1500,
  actions: [auto, list, shelf, live, stays, asksFirst, sure, slow, timed, payEditor, broken, typed],
  entries: [setKind, setPrice, plansLive, planLive],
  roles: {
    agent: { actions: ['plan.edit', 'plan.change', 'note.edit', 'auto', 'list', 'shelf', 'live', 'stays', 'asks', 'sure', 'slow', 'timed', 'broken', 'typed'], functions: ['note.keep', 'slow.keep', 'broken.keep'], data: ['plans.*'] },
    'agent-secrets': { actions: ['pay'], functions: ['pay.keep'], data: ['secrets.*'] },
  },
  functions: () => [
    { id: 'slow.keep', description: 'Keeps the note, slowly.', execute: () => new Promise((resolve) => setTimeout(resolve, slowFor.ms)) },
    { id: 'broken.keep', description: 'Never keeps it.', execute: async () => Promise.reject(new Error('no')) },
    { id: 'pay.keep', description: 'Pays.', execute: async (data) => void paid.push(data) },
  ],
};

export const Changes = z.array(
  z.object({ id: z.string(), title: z.string(), isNew: z.boolean(), undone: z.boolean(), stays: z.string().nullable(), fields: z.array(z.object({ label: z.string(), before: z.unknown(), after: z.unknown() })) }),
);
export type Here = World & { call: Call; key: string; id: string; rows: () => Promise<{ id: number; name: string; price: string; kind: string }[]>; changes: () => Promise<z.infer<typeof Changes>>; undo: (id: string | undefined) => Promise<unknown> };
export const Rows = z.array(z.object({ id: z.number(), name: z.string(), price: z.string(), kind: z.string() }));
export const worldWith = async (plans: readonly string[], options: string[] = [], config: Partial<AgentsConfig> = {}, over: Extra = {}): Promise<Here> => {
  const made = await world(config, { ...extra, ...over });
  for (const name of plans) await made.pool.query("INSERT INTO plans (name, price, kind) VALUES ($1, '100', 'open')", [name]);
  const { id, key } = await made.agents.connect({ person: 'ada', name: 'Claude', options });
  const ada = functionsOf(made.agents, 'ada');
  return {
    ...made,
    id,
    key,
    call: caller(made.server, key),
    rows: async () => Rows.parse((await made.pool.query('SELECT * FROM plans ORDER BY id')).rows),
    changes: async () => Changes.parse(await ada('agents.changes')),
    undo: (change) => ada('agents.undo', { change }),
  };
};
export const asAda = (here: World, fingerprint: string, context: Record<string, unknown>): Promise<Response> => post(here.server, mintDevToken('ada'), { fingerprint, context }, {}, '/api/vex');
export const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export const at = (screen: string, label: string, nth: number): number => Number([...screen.matchAll(new RegExp(`\\[(\\d+)\\] \\w+ "${label}"`, 'g'))][nth]?.[1]);

