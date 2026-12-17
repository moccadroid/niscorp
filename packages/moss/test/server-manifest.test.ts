import { describe, it, expect, vi, afterEach } from 'vitest';
import { scopeGrants } from '@niscorp/vex';
import type { SeedEntry, SeedMutation } from '@niscorp/vex';
import type { Data } from '../src/data';
import { compile } from '@niscorp/prism';
import type { NiscApp } from '../src/manifest';
import { buildRunningManifest } from '../src/server/server';
import { rowsDouble } from './saved-double';

type EntriesAskedFirst = Parameters<Data['askEntriesFirst']>[0];

const open: SeedEntry = { fingerprint: 'deals/open', dsl: { from: ['deals'], fields: ['deals.id'] } };
const close: SeedMutation = { fingerprint: 'deals/close', mutation: { op: 'update', table: 'deals', set: { open: false }, where: { eq: ['deals.id', { $context: 'id' }] } } };
const unbounded: SeedMutation = { fingerprint: 'deals/clear', mutation: { op: 'delete', table: 'deals', where: { eq: ['deals.open', false] } } };

const appWith = (more: Partial<NiscApp> = {}): NiscApp => ({ charter: { public: ['home'] }, actions: { home: { id: 'home' } }, entries: [open, close], ...more });

const dataDouble = (): { data: Pick<Data, 'grants' | 'dropOnChange' | 'pointer' | 'askEntriesFirst' | 'vexEntry' | 'compileQuery'>; asked: EntriesAskedFirst[] } => {
  const asked: EntriesAskedFirst[] = [];
  return {
    asked,
    data: {
      grants: scopeGrants(['deals']),
      dropOnChange: () => undefined,
      pointer: { read: async () => 0, move: async () => true },
      askEntriesFirst: (first) => {
        asked.push(first);
      },
      vexEntry: async () => undefined,
      compileQuery: () => undefined,
    },
  };
};

afterEach(() => {
  vi.useRealTimers();
});

describe('the generation pointer, as the server stands it up', () => {
  const readsOver = async (runtime: Parameters<typeof buildRunningManifest>[1]): Promise<number> => {
    vi.useFakeTimers();
    const { data } = dataDouble();
    let reads = 0;
    const running = await buildRunningManifest(appWith(), runtime, { ...data, pointer: { read: async () => (reads += 1, 0), move: async () => true } });
    running.watch();
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    running.stop();
    return reads;
  };

  it('with no fabric nobody else moves it: it is read once, at the start', async () => {
    expect(await readsOver({})).toBe(1);
  });

  it('with a fabric it is read every minute, and `generationPollMs` sets how often', async () => {
    expect(await readsOver({ fabric: { publish: () => undefined, subscribe: () => () => undefined } })).toBe(4);
    expect(await readsOver({ generationPollMs: 90_000 })).toBe(3);
  });
});

describe('the running manifest, as the server stands it up', () => {
  it('is what the data module asks for an entry: it answers the ones the app shipped, compiled', async () => {
    const { data, asked } = dataDouble();
    const running = await buildRunningManifest(appWith(), {}, data);
    expect(asked).toHaveLength(1);
    expect((await asked[0]?.entries())?.map((row) => row.key)).toEqual(['deals/open', 'deals/close']);
    expect(await asked[0]?.get('deals/open')).toMatchObject({ kind: 'ok', protected: true, dsl: open.dsl });
    expect(await asked[0]?.get('deals/open')).toBe(await running.cacheEntry('deals/open'));
  });

  it('answers, to the person who saved it, a read vex wrote and that person saved', async () => {
    const { data, asked } = dataDouble();
    const mapping = { $ref: '$.result' };
    const written = { kind: 'ok' as const, dsl: { from: ['deals'], fields: ['deals.id'] }, prismIr: await compile(mapping), mapping, requestHash: 'h', createdAt: 1 };
    const rows = rowsDouble();
    const running = await buildRunningManifest(appWith(), {}, { ...data, vexEntry: async (fingerprint) => (fingerprint === 'fp_written' ? written : undefined) }, {
      of: (scope) => rows.as(String(scope['userId'])),
      published: () => rows.as('*'),
    });
    await running.sessionArtifacts('ada', async () => ({ roles: ['public'], installed: undefined, saved: rows.as('ada') })).save([{ kind: 'read', id: 'fp_written', body: undefined }]);

    expect(await asked[0]?.get('fp_written', { userId: 'ada' })).toMatchObject({ kind: 'ok', dsl: written.dsl });
    expect(await asked[0]?.get('fp_written', { userId: 'ben' })).toBeUndefined();
  });

  it('follows a set of entries handed over afterwards', async () => {
    const { data, asked } = dataDouble();
    const running = await buildRunningManifest(appWith(), {}, data);
    await running.replaceEntries('bundles', [{ ...open, fingerprint: 'ext/open' }]);
    expect((await asked[0]?.entries())?.map((row) => row.key)).toEqual(['deals/open', 'deals/close', 'ext/open']);
  });

  it('an app that ships no entry answers none', async () => {
    const { data, asked } = dataDouble();
    await buildRunningManifest(appWith({ entries: undefined }), {}, data);
    expect(await asked[0]?.entries()).toEqual([]);
  });

  it('an entry vex cannot run refuses the boot', async () => {
    const { data } = dataDouble();
    await expect(buildRunningManifest(appWith({ entries: [open, unbounded] }), {}, data)).rejects.toThrow(/Mutation seed "deals\/clear" fails the authoring lint/);
  });

  it('compiles every seeded read at boot and on a refresh where the app names upgradedColumns, and none where it names none', async () => {
    const { data } = dataDouble();
    const compiled: unknown[] = [];
    const compileQuery: Data['compileQuery'] = (dsl) => {
      compiled.push(dsl);
      if (dsl.fields?.includes('deals.body') === true) throw new Error('This read returns deals.body, which is upgraded where it is read, without deals.grammar.');
    };
    const body: SeedEntry = { fingerprint: 'deals/body', dsl: { from: ['deals'], fields: ['deals.body'] } };
    const upgradedColumns = { deals: { body: { stamp: 'grammar', kind: 'acme.deals/body' } } };

    await buildRunningManifest(appWith({ entries: [open, close, body] }), {}, { ...data, compileQuery });
    expect(compiled).toEqual([]);

    await expect(buildRunningManifest(appWith({ entries: [open, close, body], upgradedColumns }), {}, { ...data, compileQuery })).rejects.toThrow(
      'Seeded reads that do not run — refusing to serve:\n  "deals/body": This read returns deals.body',
    );
    expect(compiled).toEqual([open.dsl, body.dsl]);

    const running = await buildRunningManifest(appWith({ upgradedColumns }), {}, { ...data, compileQuery });
    await expect(running.replaceEntries('bundles', [body])).rejects.toThrow('Refresh refused — seeded reads that do not run:\n  "deals/body"');
  });

  it('a manifest that is refused is asked nothing', async () => {
    const { data, asked } = dataDouble();
    const incoherent = appWith({ actions: { home: { id: 'home' }, 'home.sub': { id: 'home.sub' } } });
    await expect((async () => buildRunningManifest(incoherent, {}, data))()).rejects.toThrow(/^Charter is incoherent — refusing to serve:/);
    expect(asked).toEqual([]);
  });
});
