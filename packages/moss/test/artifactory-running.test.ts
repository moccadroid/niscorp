import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { scopeGrants } from '@niscorp/vex';
import type { ActionDefinition } from '@niscorp/nova';
import { createRunningManifest } from '../src/artifactory';
import type { RunningManifest } from '../src/artifactory';
import type { Pointer } from '../src/artifactory/generation';
import { receiveManifest } from '../src/manifest';
import type { ShellManifest } from '../src/manifest';
import type { SavedVersion } from '../src/artifactory/saves';
import type { RunningManifestConfig } from '../src/artifactory/running';
import type { ShippedManifest } from '../src/manifest/verify';
import { nobody } from './saved-double';

const home: ActionDefinition = { id: 'home' };
const panel: ActionDefinition = { id: 'panel' };
const desk: ActionDefinition = { id: 'ext.belts.desk' };
const grades: ActionDefinition = { id: 'ext.belts.grades' };
const pay: ActionDefinition = { id: 'ext.pay.checkout' };

const shippedApp = (): ShippedManifest => ({
  charter: { public: ['home'], member: { actions: ['home', 'panel', 'ext.*'] } },
  assignments: { usr_1: ['member'] },
  actions: { home, panel },
  entries: [{ fingerprint: 'deals/open', dsl: { from: ['deals'], fields: ['deals.id'] } }],
});

const installedOnly: RunningManifestConfig['installedOnly'] = (ids, installed) =>
  installed === undefined ? ids : ids.filter((id) => !id.startsWith('ext.') || installed.has(id.split('.')[1] ?? ''));

const running = (shipped: ShippedManifest, more: Partial<RunningManifestConfig> = {}): ReturnType<typeof createRunningManifest> =>
  createRunningManifest({ shipped, grants: scopeGrants(['deals']), installedOnly, shells: [], ...more });

const SHELL: ShellManifest = { canvases: [] };
const definitionsOf = async (manifest: RunningManifest, roles: readonly string[], installed?: readonly string[]): Promise<Readonly<Record<string, ActionDefinition>>> =>
  (await manifest.artifactsFor(SHELL, nobody(roles, installed))).actions;

const unservable: Record<string, ActionDefinition> = { 'home.sub': { id: 'home.sub' } };

describe('createRunningManifest — creating it is the boot check', () => {
  it('refuses a manifest that may not be served, in the words of a boot', () => {
    const shipped: ShippedManifest = { ...shippedApp(), actions: { home, ...unservable } };
    expect(() => running(shipped)).toThrow(/^Charter is incoherent — refusing to serve:\n {2}leaves-only: id "home" is a namespace of "home.sub"/);
  });

  it('says a chain of steps that never ends, once, and serves', () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const loop: ActionDefinition = { id: 'panel', triggers: [{ message: 'x', do: [{ emit: { channel: 'x' } }] }] };
      const manifest = running({ ...shippedApp(), actions: { home, panel: loop } });
      expect(said.mock.calls).toEqual([['[moss] a chain of steps that never ends: x —emit (panel)→ x — nova stops it at its budget when it runs (RUNAWAY_CHAIN)']]);
      manifest.replace('bundles', { [desk.id]: desk });
      expect(manifest.report().said).toHaveLength(1);
      expect(said).toHaveBeenCalledTimes(1);
    } finally {
      said.mockRestore();
    }
  });

  it('keeps the entries the app serves: the list as it shipped them, and each by its fingerprint for a shell', async () => {
    const shipped = shippedApp();
    const manifest = running(shipped);
    expect(manifest.entries()).toEqual(shipped.entries);
    const byFingerprint = (await manifest.artifactsFor(SHELL, nobody(['public']))).entries;
    expect(byFingerprint.get('deals/open')?.fingerprint).toBe('deals/open');
    expect(byFingerprint.get('deals/closed')).toBeUndefined();
  });
});

describe('replace — a named set of actions that arrived while the app runs', () => {
  it('the actions in force are what the app shipped, then each named set', () => {
    const manifest = running(shippedApp());
    expect(Object.keys(manifest.actions())).toEqual(['home', 'panel']);

    manifest.replace('bundles', { [desk.id]: desk, [grades.id]: grades });
    manifest.replace('payments', { [pay.id]: pay });
    expect(Object.keys(manifest.actions())).toEqual(['home', 'panel', desk.id, grades.id, pay.id]);

    manifest.replace('bundles', { [grades.id]: grades });
    expect(Object.keys(manifest.actions())).toEqual(['home', 'panel', grades.id, pay.id]);
  });

  it('accepted: what each set of roles had is dropped, and whoever listens is told once', async () => {
    const manifest = running(shippedApp());
    const told = vi.fn();
    const stop = manifest.onChange(told);
    const before = manifest.catalogFor(['member'], undefined);
    const definitionsBefore = await definitionsOf(manifest, ['member']);
    const verifiedBy = manifest.report();
    expect(manifest.catalogFor(['member'], undefined)).toBe(before);
    expect(await definitionsOf(manifest, ['member'])).toBe(definitionsBefore);
    expect(before.ids).toEqual(['home', 'panel']);

    manifest.replace('bundles', { [desk.id]: desk });

    expect(told).toHaveBeenCalledTimes(1);
    const after = manifest.catalogFor(['member'], undefined);
    expect(after).not.toBe(before);
    expect(after.ids).toEqual([desk.id, 'home', 'panel']);
    expect(after.hash).not.toBe(before.hash);
    expect(await definitionsOf(manifest, ['member'])).not.toBe(definitionsBefore);
    expect(manifest.report()).not.toBe(verifiedBy);

    stop();
    manifest.replace('bundles', {});
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('refused: the actions in force, what the roles had and whoever listens are untouched', async () => {
    const shipped = shippedApp();
    const manifest = running(shipped);
    manifest.replace('bundles', { [desk.id]: desk });
    const told = vi.fn();
    manifest.onChange(told);
    const inForce = manifest.actions();
    const catalogFirst = manifest.catalogFor(['member'], undefined);
    const definitionsFirst = await definitionsOf(manifest, ['member']);
    const verifiedBy = manifest.report();
    const appsRecord = shipped.actions;

    expect(() => manifest.replace('bundles', unservable)).toThrow(/^Refresh refused — charter incoherent over the new artifacts:\n {2}leaves-only: id "home" is a namespace of "home.sub"/);

    expect(manifest.actions()).toBe(inForce);
    expect(Object.keys(manifest.actions())).toEqual(['home', 'panel', desk.id]);
    expect(manifest.catalogFor(['member'], undefined)).toBe(catalogFirst);
    expect(await definitionsOf(manifest, ['member'])).toBe(definitionsFirst);
    expect(manifest.report()).toBe(verifiedBy);
    expect(told).not.toHaveBeenCalled();
    expect(shipped.actions).toBe(appsRecord);

    manifest.replace('payments', { [pay.id]: pay });
    expect(Object.keys(manifest.actions())).toEqual(['home', 'panel', desk.id, pay.id]);
  });

  it('a listener that throws does not stop the others being told, nor undo the switch', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const manifest = running(shippedApp());
      const told = vi.fn();
      manifest.onChange(() => {
        throw new Error('a listener of the app’s');
      });
      manifest.onChange(told);
      manifest.replace('bundles', { [desk.id]: desk });
      expect(told).toHaveBeenCalledTimes(1);
      expect(Object.keys(manifest.actions())).toContain(desk.id);
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  it('verify tries a candidate and switches to nothing', () => {
    const manifest = running(shippedApp());
    const told = vi.fn();
    manifest.onChange(told);
    const inForce = manifest.actions();

    expect(manifest.verify({ ...manifest.actions(), ...unservable }).errors.map((error) => error.check)).toEqual(['charter']);
    expect(manifest.verify({ ...manifest.actions(), [desk.id]: desk }).errors).toEqual([]);

    expect(manifest.actions()).toBe(inForce);
    expect(told).not.toHaveBeenCalled();
  });
});

describe('replace — a set that is refused, and what a set is tried against', () => {
  it('a set carrying a definition nova does not read is refused with a sentence, and nothing is switched', () => {
    const manifest = running(shippedApp());
    const typo: Record<string, ActionDefinition> = { [desk.id]: JSON.parse('{"id":"ext.belts.desk","tittle":"A typo"}') };
    const inForce = manifest.actions();

    expect(() => manifest.replace('bundles', typo)).toThrow(/^Refresh refused — actions nova does not read:\n {2}"ext\.belts\.desk" is not an action nova reads: \(root\): Unrecognized key: "tittle"$/);
    expect(manifest.actions()).toBe(inForce);
    expect(Object.isFrozen(typo)).toBe(false);
  });

  it('tries the set IN PLACE of the one of that name: what the old set had is not part of the candidate', () => {
    const opens: ActionDefinition = { id: 'panel', triggers: [{ event: 'ui:click', ref: 'open', do: [{ push: { action: desk.id } }] }] };
    const manifest = running({ ...shippedApp(), actions: { home, panel: opens } });
    manifest.replace('bundles', { [desk.id]: desk });
    const issuesOf = (report: ReturnType<typeof manifest.report>): string[] => report.charter.perRole.find((entry) => entry.role === 'member')?.issues ?? [];
    expect(issuesOf(manifest.report())).toEqual([]);

    manifest.replace('payments', { [pay.id]: pay });
    expect(issuesOf(manifest.report())).toEqual([]);
    manifest.replace('bundles', { [grades.id]: grades });
    expect(issuesOf(manifest.report()).join(' ')).toContain(desk.id);
  });
});

describe('what a set of roles has', () => {
  it('is kept by roles and install list, through the filter it was handed', () => {
    const manifest = running(shippedApp());
    manifest.replace('bundles', { [desk.id]: desk, [pay.id]: pay });

    expect(manifest.catalogFor(['member'], undefined).ids).toEqual([desk.id, pay.id, 'home', 'panel']);
    expect(manifest.catalogFor(['member'], ['belts']).ids).toEqual([desk.id, 'home', 'panel']);
    expect(manifest.catalogFor(['member'], []).ids).toEqual(['home', 'panel']);
    expect(manifest.catalogFor(['public'], ['belts']).ids).toEqual(['home']);
    expect(manifest.catalogFor(['member'], ['belts'])).toBe(manifest.catalogFor(['member'], ['belts']));
    expect(manifest.catalogFor(['member', 'public'], undefined)).toBe(manifest.catalogFor(['public', 'member'], undefined));
  });

  it('with no filter every granted action is there; one said later narrows what is answered next', () => {
    const manifest = createRunningManifest({ shipped: shippedApp(), grants: scopeGrants(['deals']), shells: [] });
    manifest.replace('bundles', { [desk.id]: desk, [pay.id]: pay });
    const everything = manifest.catalogFor(['member'], ['belts']);
    expect(everything.ids).toEqual([desk.id, pay.id, 'home', 'panel']);

    manifest.addCatalogFilter(installedOnly);

    expect(manifest.catalogFor(['member'], ['belts'])).not.toBe(everything);
    expect(manifest.catalogFor(['member'], ['belts']).ids).toEqual([desk.id, 'home', 'panel']);
    expect(manifest.catalogFor(['member'], undefined).ids).toEqual([desk.id, pay.id, 'home', 'panel']);
    manifest.addCatalogFilter((ids) => ids.filter((id) => id !== 'panel'));
    expect(manifest.catalogFor(['member'], ['belts']).ids).toEqual([desk.id, 'home']);
  });

  it('a filter that answers an id it was not handed grants nothing: neither the id nor its definition', async () => {
    const manifest = createRunningManifest({ shipped: shippedApp(), grants: scopeGrants(['deals']), shells: [] });
    manifest.replace('bundles', { [desk.id]: desk });
    manifest.addCatalogFilter((ids) => [...ids, 'panel', desk.id]);

    expect(manifest.catalogFor(['public'], undefined).ids).toEqual(['home']);
    expect(Object.keys(await definitionsOf(manifest, ['public']))).toEqual(['home']);
    expect(manifest.catalogFor(['member'], undefined).ids).toEqual([desk.id, 'home', 'panel']);
  });

  it('nor does a filter put back what the one before it took out', () => {
    const manifest = running(shippedApp());
    manifest.replace('bundles', { [desk.id]: desk, [pay.id]: pay });
    manifest.addCatalogFilter((ids) => [...ids, pay.id]);

    expect(manifest.catalogFor(['member'], ['belts']).ids).toEqual([desk.id, 'home', 'panel']);
  });

  it('the one a manifest is made with is bound by that too', () => {
    const manifest = createRunningManifest({ shipped: shippedApp(), grants: scopeGrants(['deals']), installedOnly: (ids) => [...ids, 'panel'], shells: [] });
    expect(manifest.catalogFor(['public'], undefined).ids).toEqual(['home']);
  });

  it('the definitions a set of roles has are the granted ones, each naming its layout by ref, and the store keeps the layout variant those roles are granted in its place', async () => {
    const base: ActionDefinition = { id: 'panel', layout: { component: 'Text', children: 'base' } };
    const layoutsOf = async (roles: readonly string[], installed?: readonly string[]): Promise<Readonly<Record<string, unknown>>> => (await manifest.artifactsFor(SHELL, nobody(roles, installed))).layoutStore;
    const shipped: ShippedManifest = {
      ...shippedApp(),
      charter: { public: ['home'], member: { actions: ['home', 'panel', 'ext.*'] }, lead: { extends: ['member'], layouts: ['panel.wide'] } },
      actions: { home, panel: base },
      layouts: { 'panel.wide': { action: 'panel', layout: { component: 'Text', children: 'wide' } } },
    };
    const manifest = running(shipped);
    manifest.replace('bundles', { [desk.id]: desk, [pay.id]: pay });

    const member = await definitionsOf(manifest, ['member'], ['belts']);
    expect(Object.keys(member)).toEqual(manifest.catalogFor(['member'], ['belts']).ids);
    expect(member['panel']).toEqual({ id: 'panel', layout: { ref: 'action/panel' } });
    expect(await layoutsOf(['member'], ['belts'])).toEqual({ 'action/panel': base.layout });
    expect((await layoutsOf(['member'], ['belts']))['action/panel']).toBe(base.layout);
    expect(member[desk.id]).toBe(desk);
    expect(member[pay.id]).toBeUndefined();
    expect(Object.keys(await definitionsOf(manifest, ['public']))).toEqual(['home']);

    const lead = await definitionsOf(manifest, ['lead'], ['belts']);
    expect(lead['panel']).toEqual({ id: 'panel', layout: { ref: 'action/panel' } });
    expect(await layoutsOf(['lead'], ['belts'])).toEqual({ 'action/panel': { component: 'Text', children: 'wide' } });
    expect(base.layout).toEqual({ component: 'Text', children: 'base' });
    expect(lead['home']).toBe(home);

    expect(await definitionsOf(manifest, ['lead'], ['belts'])).toBe(lead);
    manifest.replace('bundles', { [desk.id]: desk });
    expect(await definitionsOf(manifest, ['lead'], ['belts'])).not.toBe(lead);
    expect(Object.keys(await definitionsOf(manifest, ['member']))).toEqual([desk.id, 'home', 'panel']);
  });

  it('what a shell is made of is one answer: the definitions the roles have, the shell as its manifest says it, and the entries', async () => {
    const wide = { component: 'Text', children: 'wide' };
    const shipped: ShippedManifest = {
      ...shippedApp(),
      charter: { public: ['home'], member: { actions: ['home', 'panel'], layouts: ['panel.wide'] } },
      actions: { home, panel: { id: 'panel', layout: { component: 'Text', children: 'base' } } },
      layouts: { 'panel.wide': { action: 'panel', layout: wide } },
    };
    const listed = { component: 'Text', children: 'each of the side canvas' };
    const shell: ShellManifest = {
      canvases: [{ id: 'main', initial: 'home' }, { id: 'side', mode: 'list', actionLayout: listed }, { id: 'rail', actionLayout: 'dock' }],
      layout: { component: 'Frame', children: [{ component: 'CanvasSlot', props: { canvasId: 'main' } }, { ref: 'dock' }] },
      layoutStore: { dock: { component: 'Text', children: 'dock' } },
      fragments: { sheet: { kind: 'fragment', id: 'sheet', layout: { component: 'Sheet', children: [{ slot: 'body' }] } } },
    };
    const page: ShellManifest = { canvases: [{ id: 'main', initial: 'panel' }] };
    const manifest = running(shipped);

    const made = await manifest.artifactsFor(shell, nobody(['member']));
    expect(Object.keys(made.actions)).toEqual(['home', 'panel']);
    expect(made.actions['panel']?.layout).toEqual({ ref: 'action/panel' });
    expect(made.canvases).toEqual([{ id: 'main', initial: 'home' }, { id: 'side', mode: 'list', actionLayout: 'canvas/side' }, { id: 'rail', actionLayout: 'dock' }]);
    expect(made.frame).toBe('frame');
    expect(Object.keys(made.layoutStore ?? {})).toEqual(['dock', 'frame', 'canvas/side', 'action/panel']);
    expect(made.layoutStore?.['dock']).toBe(shell.layoutStore?.['dock']);
    expect(made.layoutStore?.['frame']).toBe(shell.layout);
    expect(made.layoutStore?.['canvas/side']).toBe(listed);
    expect(shell.canvases[1]?.actionLayout).toBe(listed);
    expect(made.layoutStore?.['action/panel']).toBe(wide);
    expect(made.fragments).toBe(shell.fragments);
    expect([...made.entries.keys()]).toEqual(['deals/open']);
    expect(Object.keys(made.components).sort()).toEqual(['ActionSlot', 'CanvasSlot', 'Frame', 'Sheet', 'Text']);

    const forPage = await manifest.artifactsFor(page, nobody(['public']));
    expect(forPage.canvases).toEqual(page.canvases);
    expect('frame' in forPage || 'fragments' in forPage).toBe(false);
    expect(forPage.layoutStore).toEqual({});
    expect(Object.keys(forPage.actions)).toEqual(['home']);
    expect(forPage.entries).toBe(made.entries);
  });

  it('an action with no layout, or one that names a layout of the store by its id, is handed over as it is', async () => {
    const bare: ActionDefinition = { id: 'home' };
    const byId: ActionDefinition = { id: 'panel', layout: 'dock' };
    const manifest = running({ ...shippedApp(), actions: { home: bare, panel: byId } });
    const made = await manifest.artifactsFor({ canvases: [], layoutStore: { dock: { component: 'Text', children: 'dock' } } }, nobody(['member']));
    expect(made.actions['home']).toBe(bare);
    expect(made.actions['panel']).toBe(byId);
    expect(Object.keys(made.layoutStore ?? {})).toEqual(['dock']);
  });

  it('the component names a shell may mention are read off the actions in force and the shell, with the contracts it declares', async () => {
    const manifest = running({ ...shippedApp(), actions: { home: { id: 'home', layout: { component: 'Heading', children: 'Home' } }, panel } });
    const shell = {
      canvases: [{ id: 'main', initial: 'home' }],
      layout: { component: 'Frame', children: [{ component: 'CanvasSlot', props: { canvasId: 'main' } }] },
      fragments: { sheet: { kind: 'fragment' as const, id: 'sheet', layout: { component: 'Sheet', children: [{ slot: 'body' }] } } },
      components: { Chart: { meta: { description: 'a chart' } } },
    };
    const componentsOf = async (): Promise<Readonly<Record<string, unknown>>> => (await manifest.artifactsFor(shell, nobody(['public']))).components;
    const read = await componentsOf();
    expect(Object.keys(read).sort()).toEqual(['ActionSlot', 'CanvasSlot', 'Chart', 'Frame', 'Heading', 'Sheet']);
    expect(read['Chart']).toEqual({ meta: { description: 'a chart' } });
    expect(read['Heading']).toEqual({});
    expect(await componentsOf()).toBe(read);

    manifest.replace('bundles', { [desk.id]: { id: desk.id, layout: { component: 'Ledger' } } });
    expect(Object.keys(await componentsOf())).toContain('Ledger');
  });

  it('the actions are walked as often for sixty shells as for one, with what is published read and without', async () => {
    const published: SavedVersion[] = [{ kind: 'fragment', id: 'sheet', save: 's1', createdAt: '2026-12-29T00:00:00Z', copiedFrom: null, body: { kind: 'fragment', id: 'sheet', layout: { component: 'Sheet' } } }];
    const walksFor = async (count: number, versions: readonly SavedVersion[]): Promise<number> => {
      let walks = 0;
      const node = { component: 'Heading', children: 'Home' };
      const layout = new Proxy(node, { ownKeys: (target) => ((walks += 1), Reflect.ownKeys(target)) });
      const shells: ShellManifest[] = Array.from({ length: count }, (_, at) => ({ canvases: [{ id: `main${at}`, initial: 'home' }] }));
      const shipped = { ...shippedApp(), actions: { home: { id: 'home', layout }, panel } };
      receiveManifest(shipped);
      const manifest = running(shipped, { shells, published: async () => versions });
      await manifest.readPublished();
      for (const shell of shells) await manifest.artifactsFor(shell, nobody(['public']));
      return walks;
    };
    expect(await walksFor(60, [])).toBe(await walksFor(1, []));
    expect(await walksFor(60, published)).toBe(await walksFor(1, published));
  });
});

describe('an action that arrives under another of its id', () => {
  const unread = { id: desk.id, triggers: 'none' } as unknown as ActionDefinition;

  it.each([
    ['one nova does not read', unread],
    ['no object at all', null as unknown as ActionDefinition],
  ])('%s: is refused once the set that covered it goes', (_, unread) => {
    const manifest = running(shippedApp());
    manifest.replace('b', { [grades.id]: grades });
    manifest.replace('c', { [desk.id]: desk });
    manifest.replace('b', { [desk.id]: unread });
    expect(() => manifest.replace('c', {})).toThrow(/^Refresh refused — actions nova does not read:/);
    expect(manifest.actions()[desk.id]).toBe(desk);
  });

  it('is said, and refuses a refresh, once what was published over it is withdrawn', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const version = { save: 's1', createdAt: '2026-12-29T00:00:00Z', copiedFrom: null };
      let published: SavedVersion[] = [{ ...version, kind: 'action', id: desk.id, body: desk }];
      const manifest = running(shippedApp(), { published: async () => published });
      await manifest.readPublished();
      expect(desk.id in manifest.actions()).toBe(true);
      manifest.replace('b', { [desk.id]: unread });
      published = [];
      await manifest.readPublished();
      expect(said.mock.calls.flat().join('\n')).toContain(`"${desk.id}" is not an action nova reads`);
      const once = said.mock.calls.length;
      await manifest.readPublished();
      expect(said.mock.calls.length).toBeGreaterThan(once);
      expect(() => manifest.refresh()).toThrow(/actions nova does not read/);
    } finally {
      said.mockRestore();
    }
  });
});

describe('what the app shipped, and a set that was taken', () => {
  it('the record the app shipped is read and never written', () => {
    const shipped = shippedApp();
    const handedOver = shipped.actions;
    const manifest = running(shipped);

    manifest.replace('bundles', { [desk.id]: desk });
    manifest.refresh();

    expect(Object.keys(manifest.actions())).toEqual(['home', 'panel', desk.id]);
    expect(shipped.actions).toBe(handedOver);
    expect(Object.keys(shipped.actions)).toEqual(['home', 'panel']);
  });

  it('refresh ships nothing: it verifies what is in force again, drops what was derived and tells whoever listens', () => {
    const manifest = running(shippedApp());
    manifest.replace('bundles', { [desk.id]: desk });
    const told = vi.fn();
    manifest.onChange(told);
    const inForce = Object.keys(manifest.actions());
    const catalogBefore = manifest.catalogFor(['member'], undefined);
    const verifiedBy = manifest.report();

    manifest.refresh();

    expect(Object.keys(manifest.actions())).toEqual(inForce);
    expect(manifest.catalogFor(['member'], undefined)).not.toBe(catalogBefore);
    expect(manifest.catalogFor(['member'], undefined)).toEqual(catalogBefore);
    expect(manifest.report()).not.toBe(verifiedBy);
    expect(manifest.report().errors).toEqual([]);
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('a set that is taken is frozen where it stands: it is replaced, not edited', () => {
    const manifest = running(shippedApp());
    const editable: ActionDefinition = { id: desk.id, title: 'Desk', data: { open: false } };
    const set: Record<string, ActionDefinition> = { [desk.id]: editable };

    manifest.replace('bundles', set);

    expect(() => {
      set[grades.id] = grades;
    }).toThrow(TypeError);
    expect(() => {
      delete set[desk.id];
    }).toThrow(TypeError);
    expect(() => {
      editable.title = 'Front desk';
    }).toThrow(TypeError);
    expect(() => {
      Object.assign(editable.data ?? {}, { open: true });
    }).toThrow(TypeError);
    expect(manifest.actions()[desk.id]).toEqual({ id: desk.id, title: 'Desk', data: { open: false } });

    manifest.replace('bundles', { [desk.id]: { ...editable, title: 'Front desk' } });
    expect(manifest.actions()[desk.id]?.title).toBe('Front desk');
  });

  it('a set that is refused is left as the caller wrote it', () => {
    const manifest = running(shippedApp());
    const refused: Record<string, ActionDefinition> = { 'home.sub': { id: 'home.sub' } };

    expect(() => manifest.replace('bundles', refused)).toThrow(/^Refresh refused/);

    expect(Object.isFrozen(refused)).toBe(false);
  });
});

describe('watch — the pointer the other processes poll', () => {
  const pointerRow = (): { pointer: Pointer; poke: () => void; moves: () => number } => {
    const state = { n: 0, moves: 0 };
    return {
      pointer: {
        read: async () => state.n,
        move: async (from) => {
          if (state.n !== from) return false;
          state.n += 1;
          state.moves += 1;
          return true;
        },
      },
      poke: () => void (state.n += 1),
      moves: () => state.moves,
    };
  };
  // The pointer is polled on a timer, and the clock is the test's: a moment moves it on by
  // one poll interval, with everything that look started run to its end.
  const EVERY_MS = 60_000;
  const aMoment = (): Promise<unknown> => vi.advanceTimersByTimeAsync(EVERY_MS);
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('before it watches a switch moves nothing; after, each switch moves the pointer once', async () => {
    const { pointer, moves } = pointerRow();
    const manifest = running(shippedApp(), { pointer: pointer });
    try {
      manifest.replace('bundles', { [desk.id]: desk });
      await aMoment();
      expect(moves()).toBe(0);
      expect(manifest.generation()).toBe(-1);

      manifest.watch()?.told.hearing(false);
      await aMoment();
      expect(manifest.generation()).toBe(0);
      manifest.replace('bundles', {});
      await aMoment();
      expect(moves()).toBe(1);
      expect(manifest.generation()).toBe(1);

      expect(() => manifest.replace('bundles', unservable)).toThrow(/^Refresh refused/);
      await aMoment();
      expect(moves()).toBe(1);
    } finally {
      manifest.stop();
    }
  });

  it('a move another process made reads the sets that live in rows again, and moves nothing', async () => {
    const { pointer, poke, moves } = pointerRow();
    const rows: { now: Record<string, ActionDefinition> } = { now: { [desk.id]: desk } };
    const shipped = shippedApp();
    const manifest = running(shipped, { pointer: pointer });
    try {
      const integrations = manifest.claim('integrations', 'the feature "integrations"');
      integrations.setLoader(async () => rows.now);
      integrations.replace(rows.now);
      manifest.replace('bundles', { [pay.id]: pay });
      manifest.watch()?.told.hearing(false);
      await aMoment();
      const told = vi.fn();
      manifest.onChange(told);

      rows.now = { [desk.id]: desk, [grades.id]: grades };
      poke();
      await aMoment();

      expect(Object.keys(manifest.actions())).toEqual(['home', 'panel', desk.id, grades.id, pay.id]);
      expect(Object.keys(shipped.actions)).toEqual(['home', 'panel']);
      expect(told).toHaveBeenCalledTimes(1);
      expect(moves()).toBe(0);

      await aMoment();
      expect(told).toHaveBeenCalledTimes(1);
    } finally {
      manifest.stop();
    }
  });

  it('a move made while this process could not read the pointer yet is followed once it can', async () => {
    const { pointer, poke, moves } = pointerRow();
    const rows: { now: Record<string, ActionDefinition> } = { now: { [desk.id]: desk } };
    const database = { away: true };
    const read = async (): Promise<number> => {
      if (database.away) throw new Error('the database went away');
      return pointer.read();
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const manifest = running(shippedApp(), { pointer: { ...pointer, read } });
    try {
      const integrations = manifest.claim('integrations', 'the feature "integrations"');
      integrations.setLoader(async () => rows.now);
      integrations.replace(rows.now);
      manifest.watch()?.told.hearing(false);
      await aMoment();

      rows.now = { [desk.id]: desk, [grades.id]: grades };
      poke();
      database.away = false;
      await aMoment();

      expect(Object.keys(manifest.actions())).toEqual(['home', 'panel', desk.id, grades.id]);
      expect(moves()).toBe(0);
    } finally {
      manifest.stop();
      vi.restoreAllMocks();
    }
  });

  it('a set has its place from when its loader was named, whichever set was replaced first', async () => {
    const { pointer, poke, moves } = pointerRow();
    const rows: { now: Record<string, ActionDefinition> } = { now: { [desk.id]: desk } };
    const manifest = running(shippedApp(), { pointer: pointer });
    try {
      const told = vi.fn();
      manifest.onChange(told);
      const integrations = manifest.claim('integrations', 'the feature "integrations"');
      integrations.setLoader(async () => rows.now);
      expect(Object.keys(manifest.actions())).toEqual(['home', 'panel']);
      expect(told).not.toHaveBeenCalled();

      manifest.replace('bundles', { [pay.id]: pay });
      integrations.replace(rows.now);
      manifest.watch()?.told.hearing(false);
      await aMoment();

      rows.now = { [desk.id]: desk, [grades.id]: grades };
      poke();
      await aMoment();

      expect(Object.keys(manifest.actions())).toEqual(['home', 'panel', desk.id, grades.id, pay.id]);
      expect(told).toHaveBeenCalledTimes(3);
      expect(moves()).toBe(0);
    } finally {
      manifest.stop();
    }
  });

  it('a set handed to one process is that process’s: another follows the pointer, and does not have the set', async () => {
    const { pointer } = pointerRow();
    const here = running(shippedApp(), { pointer: pointer });
    const there = running(shippedApp(), { pointer: pointer });
    try {
      there.replace('bundles', { [desk.id]: desk });
      here.watch()?.told.hearing(false);
      there.watch()?.told.hearing(false);
      await aMoment();
      const told = vi.fn();
      there.onChange(told);
      const catalogThere = there.catalogFor(['member'], undefined);

      here.replace('bundles', { [pay.id]: pay });
      await aMoment();

      expect(there.generation()).toBe(here.generation());
      expect(told).toHaveBeenCalledTimes(1);
      expect(there.catalogFor(['member'], undefined)).not.toBe(catalogThere);
      expect(Object.keys(here.actions())).toEqual(['home', 'panel', pay.id]);
      expect(Object.keys(there.actions())).toEqual(['home', 'panel', desk.id]);
    } finally {
      here.stop();
      there.stop();
    }
  });

  it('a set both processes name a loader for is read again by the other when one replaces it', async () => {
    const { pointer } = pointerRow();
    const rows: { now: Record<string, ActionDefinition> } = { now: { [desk.id]: desk } };
    const load = async (): Promise<Record<string, ActionDefinition>> => rows.now;
    const here = running(shippedApp(), { pointer: pointer });
    const there = running(shippedApp(), { pointer: pointer });
    try {
      const owned = [here, there].map((manifest) => manifest.claim('bundles', 'the feature "bundles"'));
      for (const set of owned) {
        set.setLoader(load);
        set.replace(await load());
      }
      here.watch()?.told.hearing(false);
      there.watch()?.told.hearing(false);
      await aMoment();

      rows.now = { [desk.id]: desk, [pay.id]: pay };
      owned[0]?.replace(await load());
      await aMoment();

      expect(Object.keys(here.actions())).toEqual(['home', 'panel', desk.id, pay.id]);
      expect(Object.keys(there.actions())).toEqual(['home', 'panel', desk.id, pay.id]);
    } finally {
      here.stop();
      there.stop();
    }
  });

  it('a set that was claimed is replaced by whoever claimed it, and by nobody else', () => {
    const manifest = running(shippedApp());
    const integrations = manifest.claim('integrations', 'the feature "integrations"');
    integrations.replace({ [desk.id]: desk });
    expect(Object.keys(manifest.actions())).toEqual(['home', 'panel', desk.id]);

    const sentence = /^moss: the set "integrations" is the feature "integrations"'s, and only its owner replaces it\. An app hands a set over under a name of its own\.$/;
    expect(() => manifest.replace('integrations', {})).toThrow(sentence);
    expect(() => manifest.replace('integrations', { [pay.id]: pay })).toThrow(sentence);
    expect(Object.keys(manifest.actions())).toEqual(['home', 'panel', desk.id]);

    manifest.replace('bundles', { [pay.id]: pay });
    expect(Object.keys(manifest.actions())).toEqual(['home', 'panel', desk.id, pay.id]);
  });

  it('a set is claimed once: a second claim is refused, and both claimants are said', () => {
    const manifest = running(shippedApp());
    manifest.claim('bundles', 'the feature "bundles"');
    expect(() => manifest.claim('bundles', 'the feature "imports"')).toThrow(/^moss: the set "bundles" is the feature "bundles"'s, and the feature "imports" claims it too\. A set has one writer\.$/);
  });

  it('a name the app already handed a set over under cannot be claimed afterwards', () => {
    const manifest = running(shippedApp());
    manifest.replace('bundles', { [pay.id]: pay });
    expect(() => manifest.claim('bundles', 'the feature "bundles"')).toThrow(/^moss: the set "bundles" was handed over by the app, and the feature "bundles" claims it\. A set has one writer\.$/);
  });

  it('stopping ends the watching', async () => {
    const { pointer, poke } = pointerRow();
    const manifest = running(shippedApp(), { pointer: pointer });
    manifest.watch()?.told.hearing(false);
    await aMoment();
    const told = vi.fn();
    manifest.onChange(told);
    manifest.stop();
    poke();
    await aMoment();
    expect(told).not.toHaveBeenCalled();
  });
});

describe('the functions a principal’s shell may call', () => {
  const functionsApp: ShippedManifest = {
    charter: { public: ['home'], member: { actions: ['home'], functions: { allow: ['notes.*', 'notes.ad'], deny: ['zz.*'] } }, lead: { extends: ['member'], functions: ['publish'] } },
    actions: { home },
  };

  it('are the ones their roles grant, of the names the app’s functions have', async () => {
    const manifest = running(functionsApp);
    const said = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const names = ['notes.add', 'notes.list', 'publish', 'auth.leave'];
      expect([...(await manifest.artifactsFor(SHELL, nobody(['member']))).grantedFunctions(names)].sort()).toEqual(['notes.add', 'notes.list']);
      expect([...(await manifest.artifactsFor(SHELL, nobody(['lead']))).grantedFunctions(names)].sort()).toEqual(['notes.add', 'notes.list', 'publish']);
      expect([...(await manifest.artifactsFor(SHELL, nobody(['public']))).grantedFunctions(names)]).toEqual([]);
    } finally {
      said.mockRestore();
    }
  });

  it('a set of actions handed over that calls a function the roles it is granted to do not grant is refused, with the list', () => {
    const manifest = running(functionsApp);
    expect(() => manifest.replace('bundles', { 'notes.purge': { id: 'notes.purge', endpoints: { purge: { fn: 'notes.purge.all' } } } })).not.toThrow();
    expect(() => manifest.replace('bundles', { home: { id: 'home', endpoints: { leave: { fn: 'auth.leave' } } } })).toThrow(
      'Refresh refused — actions call functions the app does not have, or that their holders’ charter does not grant:\n  "public" hold "home", which calls "auth.leave": their functions do not grant it',
    );
  });

  const written = (...ids: string[]) => ids.map((id) => ({ id, description: `${id}.`, execute: async () => undefined }));

  it('the functions the first shell writes are checked once: a charter error over them refuses, and nothing is said again', () => {
    const manifest = running(functionsApp);
    expect(() => manifest.functionsWritten(written('notes.add', 'notes.list', 'publish', 'auth.leave'))).toThrow(
      'Charter is incoherent over the app’s functions — refusing to serve:\n  dead-deny: role "member" denies "zz.*" (functions) which matches nothing — silent means unprotected',
    );
  });

  it('what the charter only warns of is said once, with the functions that have no description, and a later shell says nothing', async () => {
    const warnable: ShippedManifest = { ...functionsApp, charter: { public: ['home'], member: { actions: ['home'], functions: ['notes.*', 'notes.ad'] }, lead: { extends: ['member'], functions: ['publish'] } } };
    const manifest = running(warnable);
    const said = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      manifest.functionsWritten([...written('notes.add', 'notes.list', 'auth.leave'), { id: 'notes.tag', description: '', execute: async () => undefined }]);
      manifest.functionsWritten(written('notes.add'));
      (await manifest.artifactsFor(SHELL, nobody(['member']))).grantedFunctions(['notes.add']);

      expect(said.mock.calls.map((call) => call[0])).toEqual([
        '[moss] charter: role "member" allows "notes.ad" (functions) which matches nothing',
        '[moss] charter: role "lead" allows "publish" (functions) which matches nothing',
        '[moss] charter: function "auth.leave" is granted by no role — deployed but unreachable',
        '[moss] functions with no description: notes.tag. Give each a description.',
      ]);
    } finally {
      said.mockRestore();
    }
  });

  it('an action in force that calls a function the app does not have refuses, and so does a set handed over later', () => {
    const calling: ShippedManifest = { charter: { public: { actions: ['home'], functions: ['*'] } }, actions: { home: { id: 'home', endpoints: { leave: { fn: 'auth.leave' } } } } };
    const manifest = running(calling);
    expect(() => manifest.functionsWritten(written('auth.enter'))).toThrow(
      'Actions call functions the app does not have, or that their holders’ charter does not grant — refusing to serve:\n  "home" calls "auth.leave", which the app has no function of',
    );

    const known = running(calling);
    known.functionsWritten(written('auth.leave'));
    expect(() => known.replace('bundles', { later: { id: 'later', endpoints: { go: { fn: 'auth.nope' } } } })).toThrow(
      'Refresh refused — actions call functions the app does not have, or that their holders’ charter does not grant:\n  "later" calls "auth.nope", which the app has no function of',
    );
  });
});
