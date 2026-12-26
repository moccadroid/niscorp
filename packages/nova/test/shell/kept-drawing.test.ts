import { describe, expect, it } from 'vitest';
import type { ActionDefinition } from '@action';
import { createComponentRegistry, createLayoutStore } from '@layout';
import type { LayoutNode } from '@layout';
import { canvasTreeOf, createShell, keptCanvasTreeOf } from '@shell';
import type { CanvasConfig } from '@shell';

const frozen = <Value extends object>(value: Value): Value => {
  for (const inner of Object.values(value)) if (typeof inner === 'object' && inner !== null) frozen(inner);
  return Object.freeze(value);
};

const text = (props: Record<string, unknown>): LayoutNode => frozen({ component: 'Text', props });
const card = (id: string, layout: LayoutNode | string = text({ text: '{{$.name}}' })): ActionDefinition => frozen({ id, data: { name: id }, layout });

const EVERY_CARD: LayoutNode = { for: '$.instances', as: 'one', do: { component: 'ActionSlot', props: { instanceId: '{{$one.id}}', name: '{{$one.title}}' } } };
const TRAY: CanvasConfig = { id: 'tray', mode: 'list', actionLayout: EVERY_CARD };

const setup = (actions: Record<string, ActionDefinition>, { canvases = [TRAY], onError }: { canvases?: CanvasConfig[]; onError?: (error: Error) => void } = {}) => {
  const registry = createComponentRegistry();
  for (const name of ['Text', 'Group', 'ActionSlot', 'CanvasSlot']) registry.register(name, {});
  const layoutStore = createLayoutStore();
  layoutStore.set('stored', text({ text: 'first' }));
  const shell = createShell({ canvases, registry, layoutStore, actions, ...(onError === undefined ? {} : { onError }) });
  const kept = (canvas = 'tray') => keptCanvasTreeOf(shell, canvas);
  // Whatever is kept is what drawing it anew would answer.
  const shown = (canvas = 'tray'): string => {
    const tree = JSON.stringify(kept(canvas));
    expect(tree).toBe(JSON.stringify(canvasTreeOf(shell, canvas)));
    return tree;
  };
  return { shell, registry, layoutStore, kept, shown };
};

describe('a canvas’s tree that is kept', () => {
  it('is the same object while nothing changed, and another once data did', () => {
    const { shell, kept, shown } = setup({ A: card('A'), B: card('B') });
    const a = shell.push('tray', 'A');
    shell.push('tray', 'B');
    const before = kept();
    expect(kept()).toBe(before);
    shell.getRuntime(a)?.setData({ name: 'Ada' });
    expect(kept()).not.toBe(before);
    expect(shown()).toContain('"Ada"');
    expect(kept()).toBe(kept());
  });

  it('keeps what a card drew when another one changed', () => {
    const { shell, kept } = setup({ A: card('A'), B: card('B') });
    const a = shell.push('tray', 'A');
    const b = shell.push('tray', 'B');
    const drawnBy = (id: string) => {
      const [list] = kept();
      const slot = list?.type === 'fragment' ? list.children.find((node) => node.type === 'component' && node.key === id) : undefined;
      return slot?.type === 'component' ? slot.children : undefined;
    };
    const ofB = drawnBy(b);
    shell.getRuntime(a)?.setData({ name: 'Ada' });
    expect(ofB).toBeDefined();
    expect(drawnBy(b)).toBe(ofB);
  });

  it('shows a list somebody else still has and added to, though nobody set it', () => {
    const rows = ['one'];
    const { shell, shown } = setup({ A: card('A', text({ text: '{{$.rows}}' })), B: card('B') });
    shell.getRuntime(shell.push('tray', 'A'))?.setData({ rows });
    expect(shown()).toContain('one');
    rows.push('two');
    expect(shown()).toContain('two');
  });

  it('shows a card’s title anew, and data changed in place and set again', () => {
    const { shell, shown } = setup({ A: frozen({ ...card('A'), title: '{{$.name}}' }) });
    const runtime = shell.getRuntime(shell.push('tray', 'A'));
    shown();
    const data = runtime?.getData() ?? {};
    data['name'] = 'Ada';
    runtime?.setData(data);
    expect(shown().match(/"Ada"/g)).toHaveLength(1);
  });

  it('is drawn again when a stored layout, the language or the order of the cards changes', () => {
    const { shell, shown } = setup({ A: card('A', 'stored'), B: card('B', text({ label: 'Hello' })) });
    shell.push('tray', 'A');
    const b = shell.push('tray', 'B');
    shown();
    shell.setLayout('stored', text({ text: 'second' }));
    expect(shown()).toContain('"second"');
    shell.setPhrases(frozen({ Hello: 'Hallo' }));
    expect(shown()).toContain('"Hallo"');
    shell.removeInstance('tray', b);
    expect(shown()).not.toContain('"Hallo"');
  });

  it('is not kept where a layout or a phrasebook can be changed in place', () => {
    const open = { component: 'Text', props: { label: 'Hello' } };
    const { shell, layoutStore, shown } = setup({ A: { id: 'A', layout: open }, B: card('B', 'stored') });
    shell.push('tray', 'A');
    shell.push('tray', 'B');
    shown();
    open.props.label = 'Good day';
    expect(shown()).toContain('"Good day"');
    const stored = { component: 'Text', props: { text: 'second' } };
    layoutStore.set('stored', stored);
    shown();
    stored.props.text = 'third';
    expect(shown()).toContain('"third"');
    const book: Record<string, string> = {};
    shell.setPhrases(book);
    shown();
    book['Good day'] = 'Guten Tag';
    expect(shown()).toContain('"Guten Tag"');
  });

  it('follows a canvas inside it', () => {
    const { shell, kept, shown } = setup(
      { A: card('A') },
      { canvases: [{ id: 'outer', actionLayout: { component: 'CanvasSlot', props: { canvasId: 'tray' } } }, TRAY] },
    );
    const a = shell.push('tray', 'A');
    expect(kept('outer')).toBe(kept('outer'));
    shell.getRuntime(a)?.setData({ name: 'Ada' });
    expect(shown('outer')).toContain('"Ada"');
  });

  it('says each time that a component is missing, and draws it once it is there', () => {
    const errors: string[] = [];
    const { shell, registry, kept, shown } = setup({ A: card('A', frozen({ component: 'Badge' })) }, { onError: (error) => errors.push(error.message) });
    shell.push('tray', 'A');
    kept();
    kept();
    expect(errors).toHaveLength(2);
    registry.register('Badge', {});
    expect(shown()).toContain('"Badge"');
    expect(errors).toHaveLength(2);
  });

  it('is drawn at every call where a card has very much data, and shows what was added to it', () => {
    const rows = Array.from({ length: 10_000 }, (_, n) => `row ${n}`);
    const { shell, kept, shown } = setup({ A: card('A', text({ text: '{{$.rows.length}}' })) });
    shell.getRuntime(shell.push('tray', 'A'))?.setData({ rows });
    expect(kept()).not.toBe(kept());
    rows.push('one more');
    expect(shown()).toContain('10001');
  });

  it('binds the fields to the tree it answers, also after another was drawn for somebody', () => {
    const rows = [{ said: 'a' }, { said: 'b' }];
    const field: LayoutNode = frozen({ for: '$.rows', as: 'row', do: { component: 'Text', ref: 'said', model: '$row.said' } });
    const { shell, kept } = setup({ A: card('A', field) });
    const a = shell.push('tray', 'A');
    shell.getRuntime(a)?.setData({ rows });
    kept();
    const [last] = rows.splice(1, 1);
    canvasTreeOf(shell, 'tray');
    if (last !== undefined) rows.push(last);
    kept();
    shell.dispatch({ type: 'ui:model', ref: 'said@rows.1.said', payload: 'typed', origin: a });
    expect(JSON.stringify(shell.getRuntime(a)?.getData())).toContain('"typed"');
  });

  it('is nobody’s to write into but the caller’s who asked for it anew', () => {
    const { shell, shown } = setup({ A: card('A') });
    shell.push('tray', 'A');
    const before = shown();
    const mine = canvasTreeOf(shell, 'tray');
    mine.length = 0;
    expect(shown()).toBe(before);
  });

  it('still tells a field which data it writes', () => {
    const field: LayoutNode = frozen({ component: 'Text', model: '$.name' });
    const { shell, kept } = setup({ A: card('A', field) });
    const a = shell.push('tray', 'A');
    kept();
    kept();
    shell.dispatch({ type: 'ui:model', ref: 'auto-Text-name', payload: 'Ada', origin: a });
    expect(shell.getRuntime(a)?.getData()['name']).toBe('Ada');
  });
});

describe('a definition found valid once', () => {
  it('is not read again where it is frozen all the way down', () => {
    let reads = 0;
    const counted: ActionDefinition = { id: 'A', layout: { component: 'Text' } };
    Object.defineProperty(counted, 'name', { enumerable: true, get: () => ((reads += 1), 'A card') });
    frozen(counted);
    setup({ A: counted });
    const once = reads;
    setup({ A: counted });
    expect(once).toBeGreaterThan(0);
    expect(reads - once).toBeLessThan(once);
  });

  it('may have a very long list in it', () => {
    const long = frozen({ id: 'A', data: { rows: Array.from({ length: 300_000 }, (_, n) => n) } });
    expect(() => setup({ A: long })).not.toThrow();
  });

  it('is read again where something in it can still change', () => {
    const layout = { component: 'Text', props: { text: 'x' } };
    const open: ActionDefinition = Object.freeze({ id: 'A', layout });
    setup({ A: open });
    Reflect.set(layout, 'component', 7);
    expect(() => setup({ A: open })).toThrow(/failed validation/);
  });
});
