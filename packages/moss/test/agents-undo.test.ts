import { describe, expect, it } from 'vitest';
import type { ActionDefinition } from '@niscorp/nova';
import type { SeedMutation } from '@niscorp/vex';
import type { AgentsConfig } from '../src/agents';
import { button, extra, input, ref, vex, wait, whichPlan, worldWith } from './agents-many-editors';
import type { Here } from './agents-many-editors';
import { caller, functionsOf, noteEditor, numberOf } from './agents-world';
import type { Extra } from './agents-world';

const select = (label: string, on: string, value: string, options: string[]) => ({ component: 'Select', ref: on, props: { label, value, options } });
const row = { ...vex('plans/by-id', { id: ref('$.plan') }), target: 'row' };
const setName: SeedMutation = { fingerprint: 'plans/name', intent: 'Set the name', mutation: { op: 'update', table: 'plans', set: { name: { $context: 'name' } }, where: { eq: ['plans.id', { $context: 'id' }] } } };
const whole = { id: ref('$.plan'), name: ref('$.row.name'), price: ref('$.row.price'), kind: ref('$.row.kind') };
const on = (event: string, steps: unknown[]) => ({ event: 'ui:click' as const, ref: event, do: steps });

const editor = (id: string, over: Record<string, unknown>): ActionDefinition => ({
  id,
  title: id,
  input: whichPlan,
  data: { plan: '', row: {}, euros: '', photo: '', note: '' },
  lifecycle: { mount: [{ call: 'row' }] },
  ...over,
});
const card = (...children: unknown[]) => ({ component: 'Card', children });

const twoWrites = editor('two', {
  layout: card(input('Name', '$.row.name'), input('Price', '$.row.price'), button('Save', 'save')),
  endpoints: { row, name: vex('plans/name', { id: ref('$.plan'), name: ref('$.row.name') }), price: vex('plans/price', { id: ref('$.plan'), price: ref('$.row.price') }) },
  triggers: [on('save', [{ call: 'name' }, { call: 'price' }])],
});
const wholeRow = editor('whole', {
  layout: card(input('Name', '$.row.name'), select('Kind', 'kind', '$.row.kind', ['open', 'all'])),
  endpoints: { row, save: vex('plans/set', whole) },
  triggers: [on('kind', [{ set: 'row.kind', value: '@event.payload' }, { call: 'save' }])],
});
const renamed = editor('renamed', {
  layout: card(input('Name', '$.row.name'), input('Euros', '$.euros'), button('Save', 'save')),
  endpoints: { row, save: vex('plans/set', whole) },
  triggers: [on('save', [{ set: 'row.price', value: '$.euros' }, { call: 'save', onSuccess: [{ set: 'euros', value: '' }] }])],
});
const linked = editor('linked', {
  layout: card(input('Price', '$.row.price'), select('Kind', 'kind', '$.row.kind', ['open', 'all']), button('Save', 'save')),
  endpoints: { row, save: vex('plans/set', whole) },
  triggers: [on('kind', [{ set: 'row.kind', value: '@event.payload' }, { set: 'row.price', value: 'as {{@event.payload}}' }]), on('save', [{ call: 'save' }])],
});
const withPhoto = editor('photo', {
  // The name is typed outside the row: a page that closes has the editor under it read its row again.
  layout: card(input('Name', '$.note'), { component: 'Button', ref: 'pick', props: { label: 'Photo', picture: '$.photo' } }, button('Save', 'save')),
  endpoints: { row, save: vex('plans/set', whole) },
  triggers: [on('pick', [{ push: { action: 'picker' } }]), { message: 'picked', do: [{ set: 'photo', value: '@event.payload' }] }, on('save', [{ call: 'save' }])],
});
const rereads = editor('rereads', {
  layout: card(input('Name', '$.row.name'), select('Kind', 'kind', '$.row.kind', ['open', 'all']), button('Cover', 'cover'), button('Save', 'save')),
  endpoints: { row, kind: vex('plans/kind', { id: ref('$.plan'), kind: ref('$.row.kind') }), save: vex('plans/set', whole) },
  triggers: [on('kind', [{ set: 'row.kind', value: '@event.payload' }, { call: 'kind', onSuccess: [{ call: 'row' }] }]), on('cover', [{ push: { action: 'picker' } }]), on('save', [{ call: 'save' }])],
});
const sections = editor('sections', {
  layout: card(select('Kind', 'kind', '$.row.kind', ['open', 'all', 'shut']), button('Save kind', 'keep'), input('Name', '$.row.name'), input('Price', '$.row.price'), input('Search', '$.note'), button('Save name', 'name'), button('Save price', 'price'), button('Archive', 'shut'), button('Restore', 'open')),
  endpoints: {
    row,
    name: vex('plans/name', { id: ref('$.plan'), name: ref('$.row.name') }),
    price: vex('plans/price', { id: ref('$.plan'), price: ref('$.row.price') }),
    keep: vex('plans/kind', { id: ref('$.plan'), kind: ref('$.row.kind') }),
    shut: vex('plans/kind', { id: ref('$.plan'), kind: 'shut' }),
    open: vex('plans/kind', { id: ref('$.plan'), kind: 'open' }),
  },
  triggers: [on('kind', [{ set: 'row.kind', value: '@event.payload' }]), on('keep', [{ call: 'keep' }]), on('name', [{ call: 'name' }]), on('price', [{ call: 'price' }]), on('shut', [{ call: 'shut' }]), on('open', [{ call: 'open' }])],
});
const picker: ActionDefinition = { id: 'picker', title: 'Picker', layout: button('Take it', 'take'), triggers: [{ event: 'ui:click', ref: 'take', do: [{ emit: { channel: 'picked', payload: '/pictures/one' } }, { pop: true }] }] };
const settings: ActionDefinition = { ...noteEditor, id: 'settings', title: 'Settings', input: { type: 'object', properties: { section: { type: 'string' } } } };
const amount = editor('amount', {
  data: { plan: '', row: {}, amount: 100 },
  layout: card(input('Amount', '$.amount'), input('Name', '$.row.name'), button('Save', 'save')),
  endpoints: { row, save: { fn: 'trim.keep' }, was: { fn: 'trim.was', target: 'was' } },
  lifecycle: { mount: [{ call: 'was', onSuccess: [{ set: 'amount', value: '$.was.amount' }, { set: 'row.name', value: '$.was.name' }] }] },
  triggers: [on('save', [{ call: 'save' }])],
});
const writesOnMount = editor('mounts', { layout: card(input('Name', '$.row.name')), endpoints: { row, seen: vex('plans/kind', { id: ref('$.plan'), kind: 'seen' }) }, lifecycle: { mount: [{ call: 'row' }, { call: 'seen' }] } });
const echo = editor('echo', { layout: { component: 'Card', props: { title: '$.note' }, children: [input('Note', '$.note')] }, endpoints: { row } });
const many: ActionDefinition = {
  id: 'many',
  title: 'Many',
  data: { rows: [1, 2, 3, 4, 5, 6].map((id) => ({ id, on: false })) },
  layout: { component: 'Card', children: [{ for: '$.rows', as: 'row', key: 'id', do: { component: 'Switch', ref: 'turn', props: { label: 'Row {{$row.id}}', on: '$row.on', value: '$row.id' } } }] },
  endpoints: { turn: { fn: 'turn.keep' } },
  triggers: [{ event: 'ui:click', ref: 'turn', do: [{ call: 'turn' }] }],
};

const kept = { amount: 100 as unknown, name: 'A', turned: 0 };
const more: Extra = {
  ...extra,
  actions: [...(extra.actions ?? []), twoWrites, wholeRow, renamed, linked, withPhoto, rereads, sections, picker, settings, amount, writesOnMount, echo, many],
  entries: [...(extra.entries ?? []), setName],
  roles: {
    ...extra.roles,
    agent: {
      actions: ['plan.edit', 'plan.change', 'note.edit', 'two', 'whole', 'renamed', 'linked', 'photo', 'rereads', 'sections', 'picker', 'settings', 'amount', 'mounts', 'echo', 'many', 'auto', 'slow', 'typed'],
      functions: ['note.keep', 'slow.keep', 'trim.keep', 'trim.was', 'turn.keep'],
      data: ['plans.*'],
    },
  },
  functions: (session) => [
    ...(extra.functions?.(session) ?? []),
    { id: 'trim.keep', description: 'Keeps it as a number, and the name trimmed.', execute: async (data) => {
      kept.amount = Number(Reflect.get(Object(data), 'amount'));
      kept.name = String(Reflect.get(Object(Reflect.get(Object(data), 'row')), 'name')).trim();
    } },
    { id: 'trim.was', description: 'As it is kept.', execute: async () => ({ amount: kept.amount, name: kept.name }) },
    { id: 'turn.keep', description: 'Turns one.', execute: async () => {
      await wait(40);
      kept.turned += 1;
    } },
  ],
};
const here = (plans: readonly string[], options: string[] = [], config: Partial<AgentsConfig> = {}): Promise<Here> => worldWith(plans, options, { asks: ['trim.was'], ...config }, more);
const edit = async ({ call }: Here, id: string, values: Record<string, unknown>, press?: string, opened: Record<string, unknown> = { plan: '1' }): Promise<string> => {
  const { text } = await call('open', { editor: id, input: opened });
  const filled = (await call('fill', { values: Object.entries(values).map(([label, value]) => ({ control: numberOf(text, label), value })) })).text;
  return press === undefined ? filled : (await call('press', { control: numberOf(filled, press) })).text;
};
const undoNewest = async (world: Here): Promise<void> => void (await world.undo((await world.changes())[0]?.id));

describe('an undo is of all that was saved', () => {
  it('with two writes of one press, and with a choice that sends the whole row', async () => {
    const two = await here(['A']);
    await edit(two, 'two', { Name: 'New', Price: '150' }, 'Save');
    expect((await two.changes())[0]?.fields.map(({ label }) => label).sort()).toEqual(['Name', 'Price']);
    await undoNewest(two);
    expect(await two.rows()).toMatchObject([{ name: 'A', price: '100' }]);

    const one = await here(['A']);
    await edit(one, 'whole', { Name: 'New', Kind: 'all' });
    expect((await one.changes())[0]?.fields.map(({ label }) => label).sort()).toEqual(['Kind', 'Name']);
    await undoNewest(one);
    expect(await one.rows()).toMatchObject([{ name: 'A', kind: 'open' }]);
  });

  it('with a field saved under another name, which the save cleared and which is nothing to warn of after', async () => {
    const world = await here(['A']);
    const after = await edit(world, 'renamed', { Name: 'New', Euros: '150' }, 'Save');
    expect((await world.changes())[0]?.fields.map(({ label }) => label).sort()).toEqual(['Euros', 'Name']);
    expect((await world.call('press', { control: numberOf(after, 'Save') })).text).not.toContain('NOTHING WAS PRESSED');
  });

  it('or says what it cannot put back: a photo chosen on a page over the editor', async () => {
    const world = await here(['A']);
    const filled = await edit(world, 'photo', { Name: 'New' }, 'Photo');
    const back = (await world.call('press', { control: numberOf(filled, 'Take it') })).text;
    await world.call('press', { control: numberOf(back, 'Save') });
    expect((await world.changes())[0]).toMatchObject({ stays: expect.stringContaining('Photo') });
  });

  it('and what was typed and is gone from the screen is never said to be saved', async () => {
    const world = await here(['A']);
    const filled = await edit(world, 'rereads', { Name: 'New', Kind: 'all' });
    expect((await world.call('press', { control: numberOf(filled, 'Save') })).text).toContain('NOTHING WAS PRESSED: "Name" was changed since you filled it in');
    const covered = await edit(world, 'rereads', { Name: 'New' }, 'Cover');
    const back = (await world.call('press', { control: numberOf(covered, 'Take it') })).text;
    expect((await world.call('press', { control: numberOf(back, 'Save') })).text).toContain('NOTHING WAS PRESSED: "Name"');
    expect(await world.rows()).toMatchObject([{ name: 'A' }]);
  });

  it('and of nothing else: not of what waits for another button, nor of a search', async () => {
    const world = await here(['A'], [], { undo: { sections: { press: { Archive: ['Restore'] } } } });
    const named = await edit(world, 'sections', { Name: 'New', Price: '150', Search: 'x' }, 'Save name');
    expect((await world.changes())[0]?.fields).toEqual([{ label: 'Name', before: 'A', after: 'New' }]);
    const shut = (await world.call('press', { control: numberOf(named, 'Archive') })).text;
    expect((await world.changes())[0]).toMatchObject({ fields: [], stays: null });
    await world.call('press', { control: numberOf(shut, 'Save price') });
    const [price, archive] = await world.changes();
    expect(price?.fields).toEqual([{ label: 'Price', before: '100', after: '150' }]);
    await world.undo(archive?.id);
    await world.undo(price?.id);
    expect(await world.rows()).toEqual([{ id: 1, name: 'New', price: '100', kind: 'open' }]);
  });

  it('nor of a choice that another button saves', async () => {
    const world = await here(['A'], [], { undo: { sections: { press: { Archive: ['Restore'] } } } });
    const named = await edit(world, 'sections', { Kind: 'all', Name: 'New' }, 'Save name');
    expect((await world.changes())[0]?.fields).toEqual([{ label: 'Name', before: 'A', after: 'New' }]);
    const shut = (await world.call('press', { control: numberOf(named, 'Archive') })).text;
    expect((await world.changes())[0]?.fields).toEqual([]);
    await world.call('press', { control: numberOf(shut, 'Save kind') });
    const [kind, archive] = await world.changes();
    expect(kind?.fields).toEqual([{ label: 'Kind', before: 'open', after: 'all' }]);
    await world.undo(archive?.id);
    expect(await world.rows()).toMatchObject([{ name: 'New', kind: 'open' }]);
  });

  it('nor of what somebody else did under a page that covered the editor', async () => {
    const world = await here(['A']);
    const { text } = await world.call('open', { editor: 'rereads', input: { plan: '1' } });
    const over = (await world.call('press', { control: numberOf(text, 'Cover') })).text;
    await world.pool.query("UPDATE plans SET kind = 'all'");
    const back = (await world.call('press', { control: numberOf(over, 'Take it') })).text;
    const filled = (await world.call('fill', { values: [{ control: numberOf(back, 'Name'), value: 'B' }] })).text;
    await world.call('press', { control: numberOf(filled, 'Save') });
    await undoNewest(world).catch(() => undefined);
    expect(await world.rows()).toMatchObject([{ kind: 'all' }]);
  });

  it('and puts a field back that another one sets', async () => {
    const world = await here(['A']);
    await edit(world, 'linked', { Kind: 'all' }, 'Save');
    expect(await world.rows()).toMatchObject([{ price: 'as all', kind: 'all' }]);
    await undoNewest(world);
    expect(await world.rows()).toMatchObject([{ price: '100', kind: 'open' }]);
  });

  it('but not of a new thing somebody changed since, in whichever editor that is seen', async () => {
    const world = await here([]);
    await edit(world, 'plan.edit', { Name: 'Basic', 'Price (€)': '100' }, 'Save', {});
    await world.pool.query("UPDATE plans SET name = 'Theirs'");
    await expect(undoNewest(world)).rejects.toThrow('"Name" is "Theirs" there now');
    expect(await world.rows()).toHaveLength(1);
  });

  it('and is not refused for how the app keeps a number or a name', async () => {
    const world = await here(['A']);
    await edit(world, 'amount', { Amount: '150', Name: 'B ' }, 'Save');
    expect(kept).toMatchObject({ amount: 150, name: 'B' });
    await undoNewest(world);
    expect(kept).toMatchObject({ amount: 100, name: 'A' });
  });
});

describe('what is kept', () => {
  it('is kept where the app writes as an account of its own', async () => {
    const world = await worldWith(['A'], [], {}, { ...more, scope: (principal) => ({ userId: `account-of-${principal ?? ''}` }) });
    expect(await edit(world, 'plan.change', { Price: '150' }, 'Save')).toContain('save: done');
    expect(await world.changes()).toHaveLength(1);
  });

  it('is not said to be new for settings opened with nothing, and says what opening an editor wrote', async () => {
    const world = await here(['A']);
    await edit(world, 'settings', { Words: 'x' }, 'Keep', {});
    expect((await world.changes())[0]).toMatchObject({ isNew: false });
    expect((await world.call('open', { editor: 'mounts', input: { plan: '1' } })).text).toContain('already saved something');
    expect((await world.changes())[0]).toMatchObject({ title: 'mounts' });
  });

  it('is not kept out by a character the database refuses', async () => {
    const world = await here(['A']);
    const { text } = await world.call('open', { editor: 'plan.change', input: { plan: '1' } });
    for (const bad of ['a\ud800', 'a\u0000']) expect((await world.call('fill', { values: [{ control: numberOf(text, 'Name'), value: bad }] })).text).toContain('leave it out');
    await world.pool.query('ALTER TABLE moss_agent_changes ADD CHECK (jsonb_array_length(fields) = 0)');
    await edit(world, 'plan.change', { Price: '150' }, 'Save');
    expect(await world.changes()).toMatchObject([{ title: 'Change plan', fields: [] }]);
  });
});

describe('what a person takes back', () => {
  it('is gone from a shell that took it in between, and ends what is running', async () => {
    const world = await here([], ['secrets']);
    const ada = functionsOf(world.agents, 'ada');
    await ada('agents.options', { connection: world.id, options: [] });
    await world.call('open', { editor: 'note.edit' });
    await ada('agents.options', { connection: world.id, options: ['secrets'] });
    await world.server.refresh();
    await wait(200);
    await ada('agents.options', { connection: world.id, options: [] });
    expect((await world.call('screen')).text).toContain('What you may do here was changed');

    kept.turned = 0;
    const { text } = await world.call('open', { editor: 'many', input: {} });
    const running = world.call('fill', { values: [1, 2, 3, 4, 5, 6].map((id) => ({ control: numberOf(text, `Row ${id}`), value: true })) });
    await wait(120);
    await ada('agents.disconnect', { connection: world.id });
    const after = kept.turned;
    await running.catch(() => undefined);
    expect(kept.turned).toBeLessThanOrEqual(after + 1);
    expect(after).toBeLessThan(6);
  });

  it('a picture is not shown because its address was typed where the screen repeats it, and the app is told the roles', async () => {
    const asked: (readonly string[])[] = [];
    const world = await here([], [], { pictureOf: async (_path, _person, roles) => void asked.push(roles) });
    await edit(world, 'echo', { Note: '/pictures/one' });
    await world.call('look', { pictures: ['/pictures/one'] });
    expect(asked).toEqual([]);
    const plain = await here(['A'], [], { pictureOf: async (_path, _person, roles) => void asked.push(roles) });
    await plain.call('open', { editor: 'plan.change', input: { plan: '1' } });
    await plain.call('look', { pictures: ['/pictures/one'] });
    expect(asked).toEqual([['agent']]);
  });

  it('and everything of theirs is gone when they are', async () => {
    const world = await here(['A']);
    await world.call('open', { editor: 'plan.change', input: { plan: '1' } });
    await world.agents.forget('ada');
    await expect(caller(world.server, world.key)('screen')).rejects.toThrow();
    expect(await world.changes()).toEqual([]);
  });
});
