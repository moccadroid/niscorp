import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ActionDefinition, LayoutNode } from '@niscorp/nova';
import type { SeedEntry, SeedMutation } from '@niscorp/vex';
import { mintDevToken } from '../src';
import type { AgentsConfig } from '../src/agents';
import { caller, functionsOf, noteEditor, numberOf, planById, planChange, planEditor, plansAll, post, screenIn, world } from './agents-world';
import type { Call, Extra, World } from './agents-world';

const setKind: SeedMutation = { fingerprint: 'plans/kind', intent: 'Set the kind', mutation: { op: 'update', table: 'plans', set: { kind: { $context: 'kind' } }, where: { eq: ['plans.id', { $context: 'id' }] } } };
const setPrice: SeedMutation = { fingerprint: 'plans/price', intent: 'Set the price', mutation: { op: 'update', table: 'plans', set: { price: { $context: 'price' } }, where: { eq: ['plans.id', { $context: 'id' }] } } };
const plansLive: SeedEntry = { ...plansAll, fingerprint: 'plans/live', refresh: 'reactive', shape: [{ id: 0, name: '', price: '' }], mapping: { $ref: '$.result' } };
const planLive: SeedEntry = { ...planById, fingerprint: 'plans/live-one', refresh: 'reactive' };

const vex = (fingerprint: string, context: Record<string, unknown> = {}) => ({ url: '/api/vex', method: 'POST' as const, request: { fingerprint, context } });
const ref = (path: string) => ({ $ref: path });
const button = (label: string, on: string, value?: unknown): LayoutNode => ({ component: 'Button', ref: on, props: { label, ...(value === undefined ? {} : { value }) } });
const input = (label: string, model: string): LayoutNode => ({ component: 'Input', model, props: { label } });
const whichPlan = z.toJSONSchema(z.object({ plan: z.string() }));

const auto: ActionDefinition = {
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
const listOf = (id: string, inside: LayoutNode[]): ActionDefinition => ({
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
const list = listOf('list', [input('Price', '$row.price'), button('Delete', 'remove', '$row.id')]);
const priced = (price: string): unknown => ({ id: '$row.id', price });
const shelf = listOf('shelf', [button('Price', 'none', '$row.price'), button('Archive', 'keep', priced('0')), button('Restore', 'keep', priced('100'))]);
const live: ActionDefinition = { ...planChange, id: 'live', title: 'Live', endpoints: { ...planChange.endpoints, row: { ...vex('plans/live-one', { id: ref('$.plan') }), target: 'row' } } };
const stays: ActionDefinition = {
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
const asksFirst: ActionDefinition = { ...planChange, id: 'asks', title: 'Asks', triggers: [{ event: 'ui:click', ref: 'remove', do: [{ push: { action: 'sure' } }] }, { message: 'sure', do: [{ call: 'remove' }] }] };
const sure: ActionDefinition = { id: 'sure', title: 'Sure?', layout: button('Yes', 'yes'), triggers: [{ event: 'ui:click', ref: 'yes', do: [{ emit: { channel: 'sure' } }, { pop: true }] }] };
const slow: ActionDefinition = { ...noteEditor, id: 'slow', title: 'Slow', endpoints: { keep: { fn: 'slow.keep' } } };
const timed: ActionDefinition = { ...slow, id: 'timed', title: 'Timed', endpoints: { keep: { fn: 'slow.keep', timeoutMs: 60 } } };
const payEditor: ActionDefinition = { ...noteEditor, id: 'pay', title: 'Pay', endpoints: { keep: { fn: 'pay.keep' } } };
const broken: ActionDefinition = { ...noteEditor, id: 'broken', title: 'Broken', endpoints: { keep: { fn: 'broken.keep' } } };
const typed: ActionDefinition = { id: 'typed', title: 'Typed', data: { path: '', words: 'hunter2' }, layout: { component: 'Card', children: [input('Path', '$.path'), { component: 'Input', model: '$.words', props: { label: 'Password', type: 'password' } }, button('Keep', 'keep')] }, endpoints: { keep: { fn: 'note.keep' } }, triggers: [{ event: 'ui:click', ref: 'keep', do: [{ call: 'keep' }] }] };

const paid: unknown[] = [];
const slowFor = { ms: 0 };
const extra: Extra = {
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

const Changes = z.array(
  z.object({ id: z.string(), title: z.string(), isNew: z.boolean(), undone: z.boolean(), stays: z.string().nullable(), fields: z.array(z.object({ label: z.string(), before: z.unknown(), after: z.unknown() })) }),
);
type Here = World & { call: Call; key: string; id: string; rows: () => Promise<{ id: number; name: string; price: string; kind: string }[]>; changes: () => Promise<z.infer<typeof Changes>>; undo: (id: string | undefined) => Promise<unknown> };
const Rows = z.array(z.object({ id: z.number(), name: z.string(), price: z.string(), kind: z.string() }));
const worldWith = async (plans: readonly string[], options: string[] = [], config: Partial<AgentsConfig> = {}, over: Extra = {}): Promise<Here> => {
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
const asAda = (here: World, fingerprint: string, context: Record<string, unknown>): Promise<Response> => post(here.server, mintDevToken('ada'), { fingerprint, context }, {}, '/api/vex');
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const at = (screen: string, label: string, nth: number): number => Number([...screen.matchAll(new RegExp(`\\[(\\d+)\\] \\w+ "${label}"`, 'g'))][nth]?.[1]);

describe('a number on a screen', () => {
  it('means nothing on another one: of two presses sent at once, the second does nothing', async () => {
    const { call, rows } = await worldWith(['A', 'B', 'C', 'D']);
    const { text } = await call('open', { editor: 'list' });
    const screen = screenIn(text);
    const [, second] = await Promise.all([call('press', { screen, control: at(text, 'Delete', 0) }), call('press', { screen, control: at(text, 'Delete', 1) })]);
    expect((await rows()).map(({ name }) => name)).toEqual(['B', 'C', 'D']);
    expect(second?.text).toContain('NOTHING WAS DONE');
  });

  it('nor in another process, which has a screen of its own', async () => {
    const first = await worldWith(['A', 'B']);
    const other = await world({}, { ...extra, db: first.database });
    const elsewhere = caller(other.server, first.key);
    await elsewhere('open', { editor: 'plan.change', input: { plan: '1' } });
    const here = await first.call('open', { editor: 'plan.change', input: { plan: '2' } });
    const filled = await elsewhere('fill', { screen: screenIn(here.text), values: [{ control: numberOf(here.text, 'Price'), value: '999' }] });
    expect(filled.text).toContain('NOTHING WAS DONE');
    expect((await first.rows()).map(({ price }) => price)).toEqual(['100', '100']);
  });

  it('is refused where the list moved under it since', async () => {
    const here = await worldWith(['B', 'C']);
    const { text } = await here.call('open', { editor: 'list' });
    await asAda(here, 'plans/add', { name: 'A', price: '100', kind: 'open' });
    await wait(150);
    const filled = await here.call('fill', { values: [{ control: at(text, 'Price', 0), value: '5' }] });
    expect(filled.text).toMatch(/in a list that changed|no longer on the screen/);
    expect(filled.text).not.toContain('= "5"');
  });
});

describe('what is said of a save', () => {
  it('that nothing was there to change, and that somebody else wrote over what was filled in', async () => {
    const gone = await worldWith(['A']);
    const { text } = await gone.call('open', { editor: 'plan.change', input: { plan: '1' } });
    const filled = await gone.call('fill', { values: [{ control: numberOf(text, 'Price'), value: '5' }] });
    await gone.pool.query('DELETE FROM plans');
    expect((await gone.call('press', { control: numberOf(filled.text, 'Save') })).text).toContain('there was nothing to change');
    expect(await gone.changes()).toEqual([]);

    const over = await worldWith(['A']);
    const shown = (await over.call('open', { editor: 'live', input: { plan: '1' } })).text;
    const named = (await over.call('fill', { values: [{ control: numberOf(shown, 'Name'), value: 'Mine' }] })).text;
    await asAda(over, 'plans/price', { id: 1, price: '777' });
    await wait(150);
    expect((await over.call('press', { control: numberOf(named, 'Save') })).text).toContain('NOTHING WAS PRESSED: "Name" was changed since you filled it in, and is "A" now');
    expect(await over.rows()).toMatchObject([{ name: 'A', price: '777' }]);
  });

  it('that it is not done yet, where it takes long, and it is kept as a change when it is', async () => {
    slowFor.ms = 500;
    const here = await worldWith([], [], {}, { waitMs: 60 });
    const { text } = await here.call('open', { editor: 'slow' });
    const filled = (await here.call('fill', { values: [{ control: numberOf(text, 'Words'), value: 'x' }] })).text;
    const pressed = (await here.call('press', { control: numberOf(filled, 'Keep') })).text;
    expect(pressed).toContain('NOT DONE YET');
    expect(pressed).not.toContain('changed nothing');
    await wait(700);
    expect(await here.changes()).toMatchObject([{ title: 'Slow', fields: [{ label: 'Words', after: 'x' }] }]);
  });

  it('that it is not known, where no answer came in time', async () => {
    slowFor.ms = 200;
    const { call } = await worldWith([], ['secrets']);
    const { text } = await call('open', { editor: 'timed' });
    expect((await call('press', { control: numberOf(text, 'Keep') })).text).toContain('NOT KNOWN whether it was done');
    const broken = (await call('open', { editor: 'broken' })).text;
    expect((await call('press', { control: numberOf(broken, 'Keep') })).text).toContain('keep: failed');
  });

  it('that a choice which takes effect at once was refused', async () => {
    const here = await worldWith(['A']);
    await here.pool.query("ALTER TABLE plans ADD CHECK (kind <> 'refused')");
    const { text } = await here.call('open', { editor: 'auto', input: { plan: '1' } });
    expect((await here.call('fill', { values: [{ control: numberOf(text, 'Kind'), value: 'refused' }] })).text).toMatch(/What filling in "Kind" ran — kind: refused \(\d+\)/);
    expect(await here.changes()).toEqual([]);
  });

  it('that it was saved, where it could not be kept as a change', async () => {
    const here = await worldWith(['A']);
    const { text } = await here.call('open', { editor: 'plan.change', input: { plan: '1' } });
    const filled = (await here.call('fill', { values: [{ control: numberOf(text, 'Price'), value: '5' }] })).text;
    await here.pool.query('ALTER TABLE moss_agent_changes RENAME TO away');
    const pressed = await here.call('press', { control: numberOf(filled, 'Save') });
    await here.pool.query('ALTER TABLE away RENAME TO moss_agent_changes');
    expect(pressed).toMatchObject({ failed: false, text: expect.stringContaining('It was saved, but could not be kept') });
    expect(await here.rows()).toMatchObject([{ price: '5' }]);
  });
});

describe('what is kept as a change', () => {
  it('is each choice that takes effect at once by itself, and what is only typed when it is saved', async () => {
    const here = await worldWith(['A']);
    const { text } = await here.call('open', { editor: 'auto', input: { plan: '1' } });
    const filled = (await here.call('fill', { values: [{ control: numberOf(text, 'Name'), value: 'New' }, { control: numberOf(text, 'Kind'), value: 'all' }, { control: numberOf(text, 'Tier'), value: '150' }] })).text;
    expect((await here.changes()).map(({ fields }) => fields)).toEqual([[{ label: 'Tier', before: '100', after: '150' }], [{ label: 'Kind', before: 'open', after: 'all' }]]);
    await here.call('press', { control: numberOf(filled, 'Save') });
    const [name] = await here.changes();
    expect(name?.fields).toEqual([{ label: 'Name', before: 'A', after: 'New' }]);
    await here.undo(name?.id);
    expect(await here.rows()).toEqual([{ id: 1, name: 'A', price: '150', kind: 'all' }]);
  });

  it('is what the agent did, and not what somebody else did meanwhile', async () => {
    const here = await worldWith(['A']);
    const { text } = await here.call('open', { editor: 'live', input: { plan: '1' } });
    await asAda(here, 'plans/price', { id: 1, price: '777' });
    await wait(150);
    const shown = (await here.call('screen')).text;
    expect(shown).toContain('"777"');
    const filled = (await here.call('fill', { values: [{ control: numberOf(shown, 'Name'), value: 'B' }] })).text;
    await here.call('press', { control: numberOf(filled, 'Save') });
    const [change] = await here.changes();
    expect(change?.fields).toEqual([{ label: 'Name', before: 'A', after: 'B' }]);
    await here.undo(change?.id);
    expect(await here.rows()).toMatchObject([{ name: 'A', price: '777' }]);
    expect(text).toContain('"100"');
  });

  it('also where it was asked first, and where another agent with other roles was there before', async () => {
    const here = await worldWith(['A']);
    const eve = await here.agents.connect({ person: 'eve', name: 'Other' });
    here.people['eve'] = ['owner'];
    await caller(here.server, eve.key)('screen');
    const { text } = await here.call('open', { editor: 'asks', input: { plan: '1' } });
    const asked = (await here.call('press', { control: numberOf(text, 'Delete') })).text;
    expect((await here.call('press', { control: numberOf(asked, 'Yes') })).text).toContain('remove: done');
    expect(await here.rows()).toEqual([]);
    expect(await here.changes()).toMatchObject([{ title: 'Asks', stays: expect.stringContaining('no way back') }]);
  });

  it('never a password, and nothing of another agent is told to one', async () => {
    const here = await worldWith([]);
    const { text } = await here.call('open', { editor: 'typed' });
    expect(text).not.toContain('hunter2');
    const filled = (await here.call('fill', { values: [{ control: numberOf(text, 'Password'), value: 'secret-1' }] })).text;
    const words = (await here.call('press', { control: numberOf(filled, 'Keep') })).text;
    expect(words).toContain('keep: done');
    expect(JSON.stringify((await here.pool.query('SELECT * FROM moss_agent_changes')).rows)).not.toContain('secret-1');
    const [change] = await here.changes();
    const second = caller(here.server, (await here.agents.connect({ person: 'ada', name: 'Second' })).key);
    expect((await second('changes')).text).toBe('Nothing was changed yet.');
    expect(await second('undo', { change: change?.id })).toMatchObject({ failed: true, text: 'There is no such change.' });
  });

  it('for 180 days', async () => {
    const here = await worldWith(['A']);
    const { text } = await here.call('open', { editor: 'auto', input: { plan: '1' } });
    await here.call('fill', { values: [{ control: numberOf(text, 'Kind'), value: 'all' }] });
    expect(await here.changes()).toHaveLength(1);
    await here.pool.query("UPDATE moss_agent_changes SET at = now() - interval '181 days'");
    expect(await here.changes()).toEqual([]);
    const later = await world({}, { ...extra, db: here.database });
    await wait(100);
    expect((await later.pool.query('SELECT id FROM moss_agent_changes')).rows).toEqual([]);
  });
});

describe('an undo', () => {
  const undo = { shelf: { press: { Archive: ['Restore'] } }, stays: { made: { id: 'made.id', input: 'plan', press: ['Delete'], editor: 'plan.change' } } };

  it('of a press is of the one that was pressed, or is refused', async () => {
    const here = await worldWith(['A', 'B', 'C'], [], { undo });
    await here.pool.query("UPDATE plans SET price = '0' WHERE name = 'C'");
    const { text } = await here.call('open', { editor: 'shelf' });
    await here.call('press', { control: at(text, 'Archive', 0) });
    const [change] = await here.changes();
    const answer = await here.undo(change?.id).then(() => 'undone', String);
    expect((await here.rows())[2]?.price).toBe('0');
    expect([answer === 'undone', (await here.rows())[0]?.price === '100']).toEqual([false, false]);
    expect(answer).toContain('could not be undone');
    expect((await here.changes())[0]?.undone).toBe(false);
  });

  it('of a later save puts back what it was, and does not take the thing away', async () => {
    const here = await worldWith([], [], { undo });
    const { text } = await here.call('open', { editor: 'stays' });
    const made = (await here.call('fill', { values: [{ control: numberOf(text, 'Name'), value: 'A' }, { control: numberOf(text, 'Price'), value: '100' }] })).text;
    const after = (await here.call('press', { control: numberOf(made, 'Save') })).text;
    const dearer = (await here.call('fill', { values: [{ control: numberOf(after, 'Price'), value: '150' }] })).text;
    await here.call('press', { control: numberOf(dearer, 'Save') });
    const [price, first] = await here.changes();
    expect([price?.isNew, first?.isNew, first?.stays]).toEqual([false, true, null]);
    expect(price?.stays).toContain('in its editor');
    await here.undo(first?.id);
    expect(await here.rows()).toEqual([]);
  });

  it('of something new says where to take it away, where the app does not say how', async () => {
    const here = await worldWith([]);
    const { text } = await here.call('open', { editor: 'plan.edit' });
    const filled = (await here.call('fill', { values: [{ control: numberOf(text, 'Name'), value: 'A' }] })).text;
    await here.call('press', { control: numberOf(filled, 'Save') });
    expect(await here.changes()).toMatchObject([{ isNew: true, stays: null }]);
    const plain = await worldWith([], [], { undo: {} });
    const shown = (await plain.call('open', { editor: 'plan.edit' })).text;
    await plain.call('press', { control: numberOf((await plain.call('fill', { values: [{ control: numberOf(shown, 'Name'), value: 'A' }] })).text, 'Save') });
    expect(await plain.changes()).toMatchObject([{ isNew: true, stays: expect.stringContaining('take it away in its own editor') }]);
  });

  it('is done once, by the first of two at once, and by the person also where an option was needed', async () => {
    const here = await worldWith(['A'], ['secrets']);
    const { text } = await here.call('open', { editor: 'auto', input: { plan: '1' } });
    await here.call('fill', { values: [{ control: numberOf(text, 'Kind'), value: 'all' }] });
    const [kind] = await here.changes();
    const both = await Promise.allSettled([here.undo(kind?.id), here.undo(kind?.id)]);
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await here.changes()).toHaveLength(2);
    const pay = (await here.call('open', { editor: 'pay' })).text;
    await here.call('press', { control: numberOf((await here.call('fill', { values: [{ control: numberOf(pay, 'Words'), value: 'x' }] })).text, 'Keep') });
    const [paying] = await here.changes();
    await expect(here.undo(paying?.id)).rejects.toThrow('is "" there now, and not "x" as it was left');
  });
});

describe('what a person lets an agent', () => {
  it('ends in the editor that is open, at once, and begins at once', async () => {
    paid.length = 0;
    const here = await worldWith([], ['secrets']);
    const ada = functionsOf(here.agents, 'ada');
    const { text } = await here.call('open', { editor: 'pay' });
    await here.call('press', { control: numberOf(text, 'Keep') });
    expect(paid).toHaveLength(1);
    await ada('agents.options', { connection: here.id, options: [] });
    const after = (await here.call('press', { control: numberOf(text, 'Keep') })).text;
    expect(after).toContain('What you may do here was changed');
    expect(paid).toHaveLength(1);
    expect((await here.call('open', { editor: 'pay' })).failed).toBe(true);
    await ada('agents.options', { connection: here.id, options: ['secrets'] });
    expect((await here.call('open', { editor: 'pay' })).text).toContain('— main: pay');
  });

  it('is looking at what is on its screen, and not at an address it typed there', async () => {
    const { call } = await worldWith([]);
    const { text } = await call('open', { editor: 'typed' });
    await call('fill', { values: [{ control: numberOf(text, 'Path'), value: '/pictures/one' }] });
    expect((await call('look', { pictures: ['/pictures/one', ''] })).text).toMatch(/no such picture.*\n.*no such picture/);
  });

  it('is shown a long text whole, or may not change it', async () => {
    const here = await worldWith(['A']);
    const show = async (length: number): Promise<string> => {
      await here.pool.query('UPDATE plans SET name = $1', ['x'.repeat(length)]);
      return (await here.call('open', { editor: 'plan.change', input: { plan: '1' } })).text;
    };
    expect(await show(5000)).toContain('x'.repeat(5000));
    const cut = await show(30_000);
    expect((await here.call('fill', { values: [{ control: numberOf(cut, 'Name'), value: 'y' }] })).text).toContain('would lose it');
  });
});

describe('beside the editors', () => {
  it('nobody signs in under a name that is an agent’s, and the page that asks is never framed', async () => {
    const { server } = await worldWith([]);
    expect(await server.principalOf(mintDevToken('agent:own:ada'))).toBeNull();
    expect(await server.principalOf(mintDevToken('ada'))).toBe('ada');
    expect((await server.request('/catalog', { headers: { authorization: `Bearer ${mintDevToken('agent:own:ada')}` } })).status).toBe(401);
    expect([server.neverFramed?.('/connect/abc'), server.neverFramed?.('/')]).toEqual([true, false]);
  });

  it('a call says its tool in the header, several come in one where that version has it, and no arguments may be null', async () => {
    const { server, key } = await worldWith([]);
    const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
    const send = (name: string | undefined) =>
      post(server, key, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta, name: 'screen', arguments: null } }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', ...(name === undefined ? {} : { 'mcp-name': name }) });
    expect(await (await send('screen')).json()).toMatchObject({ result: { resultType: 'complete' } });
    expect((await send(`=?base64?${Buffer.from('screen').toString('base64')}?=`)).status).toBe(200);
    for (const wrong of ['press', undefined]) expect([(await send(wrong)).status, await (await send(wrong)).json()]).toMatchObject([400, { error: { code: -32020 } }]);
    const both = [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'ping' }];
    expect(await (await post(server, key, both, { 'mcp-protocol-version': '2025-03-26' })).json()).toMatchObject([{ id: 1 }, { id: 2 }]);
    expect((await post(server, key, both, { 'mcp-protocol-version': '2025-11-25' })).status).toBe(400);
  });

  it('a body that is too large is not read', async () => {
    const { server, key } = await worldWith([]);
    expect((await post(server, key, 'x'.repeat(1_100_000))).status).toBe(413);
    expect((await post(server, undefined, 'x'.repeat(40_000), {}, '/api/agents/token')).status).toBe(413);
  });
});
