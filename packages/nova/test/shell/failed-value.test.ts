import { describe, expect, it } from 'vitest';
import type { ActionDefinition } from '@action';
import { createShell } from '@shell';
import type { Shell } from '@shell';
import { createComponentRegistry, createLayoutStore, renderLayout } from '@layout';
import type { LayoutNode } from '@layout';
import type { NovaError } from '@shared/errors';

const later = (ms = 5): Promise<void> => new Promise((settle) => setTimeout(settle, ms));

// 1200 × 1200 nodes is past the million steps one evaluation may take.
const people = Array.from({ length: 1200 }, (_, i) => i);
const overBudget = { $prism: { $map: { over: { $ref: '$.people' }, as: 'a', body: { $map: { over: { $ref: '$.people' }, as: 'b', body: { $var: 'b' } } } } } };
const tooEarly = { $prism: { $ref: '$.notLoadedYet' } };
const wrongType = { $prism: { $map: { over: { $ref: '$.one' }, as: 'a', body: { $var: 'a' } } } };

const shellWith = (a: Omit<ActionDefinition, 'id'>, onError: (e: NovaError) => void): { shell: Shell; id: string } => {
  const registry = createComponentRegistry();
  registry.register('Select', {});
  const shell = createShell({ canvases: [{ id: 'main' }], registry, actions: { signIn: { id: 'signIn', ...a } }, onError });
  return { shell, id: shell.push('main', 'signIn') };
};

const select = (options: unknown): Pick<ActionDefinition, 'layout'> => ({ layout: { component: 'Select', props: { options, label: 'Who' } } });
const drawn = (shell: Shell, id: string): unknown => shell.getRuntime(id)?.render();
const selectWithout = [expect.objectContaining({ name: 'Select', props: { options: undefined, label: 'Who' } })];

describe('a $prism value that fails to compute', () => {
  it('is reported once with its place, however often it is drawn, and is undefined', () => {
    const seen: NovaError[] = [];
    const { shell, id } = shellWith({ data: { people }, ...select(overBudget) }, (e) => seen.push(e));
    expect(drawn(shell, id)).toEqual(selectWithout);
    drawn(shell, id);
    drawn(shell, shell.push('main', 'signIn'));
    expect(seen.map((e) => [e.code, e.context])).toEqual([
      ['RENDER_ERROR', expect.objectContaining({ prism: 'E_BUDGET', actionId: 'signIn', component: 'Select', prop: 'options', value: overBudget })],
    ]);
  });

  it('is reported again when it fails for another reason', () => {
    const seen: NovaError[] = [];
    const { shell, id } = shellWith({ data: { people: 1 }, ...select(overBudget) }, (e) => seen.push(e));
    drawn(shell, id);
    shell.getRuntime(id)?.setData({ people });
    drawn(shell, id);
    expect(seen.map((e) => e.context?.['prism'])).toEqual(['E_TYPE', 'E_BUDGET']);
  });

  it('is not reported when the data it reads is not there', () => {
    const seen: NovaError[] = [];
    const { shell, id } = shellWith(select(tooEarly), (e) => seen.push(e));
    expect(drawn(shell, id)).toEqual(selectWithout);
    expect(seen).toEqual([]);
  });

  it('an onError that throws changes nothing on the screen', () => {
    const { shell, id } = shellWith({ data: { one: 1 }, ...select(wrongType) }, (e) => { throw e; });
    expect(drawn(shell, id)).toEqual(selectWithout);
  });

  it('in the layouts of a canvas and of the shell it is reported without an action', () => {
    const seen: NovaError[] = [];
    const failing = (): LayoutNode => ({ if: { $prism: { $add: [{ $ref: '$' }, 1] } }, then: 'yes' });
    const shell = createShell({ canvases: [{ id: 'main', actionLayout: failing() }], canvasLayout: failing(), actions: {}, onError: (e) => seen.push(e) });
    shell.getShellRenderTree();
    shell.getCanvasRenderTree('main');
    expect(seen.map((e) => [e.context?.['prism'], e.context?.['actionId']])).toEqual([['E_TYPE', undefined], ['E_TYPE', undefined]]);
  });

  it('is not reported by a layout rendered without a shell', () => {
    const seen: NovaError[] = [];
    const registry = createComponentRegistry();
    registry.register('Select', {});
    renderLayout({ component: 'Select', props: { options: wrongType } }, { one: 1 }, { store: createLayoutStore(), registry, onError: (e) => seen.push(e) });
    expect(seen).toEqual([]);
  });

  it.each([
    ['an if', { layout: { if: wrongType, then: 'yes' } }],
    ['a for', { layout: { for: wrongType, as: 'x', do: 'x' } }],
    ['a set step', { lifecycle: { mount: [{ set: 'out', value: wrongType }] } }],
    ['a payload', { lifecycle: { mount: [{ emit: { channel: 'c', payload: { deep: [wrongType] } } }] } }],
    ['the input of a navigation', { lifecycle: { mount: [{ push: { action: 'signIn', canvas: 'nowhere', input: { x: wrongType } } }] } }],
  ] satisfies [string, Omit<ActionDefinition, 'id'>][])('in %s it names the action', async (_where, screen) => {
    const seen: NovaError[] = [];
    const { shell, id } = shellWith({ data: { one: 1 }, ...screen }, (e) => seen.push(e));
    drawn(shell, id);
    await later();
    const values = seen.filter((e) => e.code === 'RENDER_ERROR');
    expect(values.map((e) => [e.context?.['prism'], e.context?.['actionId']])).toEqual([['E_TYPE', 'signIn']]);
  });
});

it('a failed call in a lifecycle hook names its action, endpoint and status', async () => {
  const seen: NovaError[] = [];
  shellWith({ endpoints: { load: { fn: 'missing' } }, lifecycle: { mount: [{ call: 'load' }] } }, (e) => seen.push(e));
  await later();
  expect(seen.map((e) => e.context)).toEqual([{ hook: 'mount', actionId: 'signIn', endpoint: 'load' }]);
});
