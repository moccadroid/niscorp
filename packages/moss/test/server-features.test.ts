import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { z } from 'zod';
import type { ActionDefinition } from '@niscorp/nova';
import { scopeGrants } from '@niscorp/vex';
import type { SeedEntry } from '@niscorp/vex';
import type { Charter } from '@niscorp/charter';
import { createDataWith } from '../src/data/data';
import { featureTablesOf } from '../src/data/migrate';
import { createGrammarUpgrader } from '../src/data/engine';
import type { Feature, FeatureSeams } from '../src/feature';
import { memoKey } from '../src/identity';
import { createRunningManifest } from '../src/artifactory';
import type { RunningManifest } from '../src/artifactory';
import { emptyRegister, startFeatures } from '../src/server/features';
import type { SeamDeps } from '../src/server/features';
import type { Env } from '../src/server/moss-server';
import { engineDouble } from './data-double';

const charter: Charter = { public: ['home'] };

const world = async (features: readonly Feature[] = []): Promise<{ deps: SeamDeps; server: Hono<Env>; operator: Hono<Env>; running: RunningManifest; start: () => Promise<void> }> => {
  const double = await engineDouble();
  const grants = scopeGrants(['notes', 'tags']);
  const data = createDataWith(
    { engine: double.engine, adapter: double.adapter, grants, grammars: await createGrammarUpgrader({}), upgradeStore: async () => undefined, askFirst: double.askFirst },
    { db: double.db, charter, featureTables: featureTablesOf({ features }) },
  );
  const running = createRunningManifest({ shipped: { charter, actions: { home: { id: 'home' } } }, grants, shells: [] });
  const server = new Hono<Env>();
  const operator = new Hono<Env>();
  const resolved = { roles: ['public'], scope: {}, installed: undefined, memoKey: memoKey(['public'], undefined) };
  const deps: SeamDeps = {
    app: { charter },
    runtime: {},
    server,
    operator,
    registered: emptyRegister(),
    identity: { resolve: async () => resolved, scopeValuesFor: async () => ({}), addActing: () => undefined },
    shells: undefined,
    acting: { end: () => false, isFor: () => false },
    pageNameAt: () => undefined,
    wire: () => async () => Promise.reject(new Error('nothing is asked here')),
    running,
    data,
  };
  return { server, operator, deps, running, start: () => startFeatures(features, deps) };
};

const keeping = (name: string): { feature: Feature; seams: () => FeatureSeams } => {
  const kept: FeatureSeams[] = [];
  return {
    feature: {
      name,
      start: (seams) => {
        kept.push(seams);
      },
    },
    seams: () => {
      const [seams] = kept;
      if (seams === undefined) throw new Error(`the feature "${name}" was not started`);
      return seams;
    },
  };
};

describe('the features, as the server starts them', () => {
  it('each is started with seams of its own: what one is handed is not what the next is', async () => {
    const first = keeping('first');
    const second = keeping('second');
    const { start } = await world([first.feature, second.feature]);
    await start();
    expect(first.seams()).not.toBe(second.seams());
  });

  it('none is handed a signing seed', async () => {
    const probe = keeping('probe');
    const { start } = await world([probe.feature]);
    await start();
    expect(Object.keys(probe.seams())).not.toContain('signingSeed');
  });
});

describe('the features — what somebody else wrote', () => {
  const kit = { Badge: { meta: { propsSchema: z.object({ tone: z.enum(['calm', 'loud']) }).strict() } }, Text: {} };
  const started = async (): Promise<FeatureSeams> => {
    const probe = keeping('probe');
    const { start, deps } = await world([probe.feature]);
    deps.app = { charter, shell: { canvases: [], components: kit } };
    await start();
    return probe.seams();
  };

  it('a layout is checked against the app’s kit: a component it has none for, a prop the component has no place for, a value its schema refuses', async () => {
    const seams = await started();
    expect(seams.layoutMisfits({ component: 'Text', children: [{ component: 'Badge', props: { tone: 'calm' } }] })).toEqual([]);
    expect(
      seams.layoutMisfits({ component: 'Text', children: [{ component: 'Chart' }, { component: 'Badge', props: { tone: 'shrill', size: 2 } }, { component: 'Badge', props: { tone: '$.tone' } }] }),
    ).toEqual(['layout uses "Chart", which this app has no component for', expect.stringMatching(/^"Badge" prop "tone" — /), '"Badge" has no prop "size"']);
  });

  it('the chains of steps that never end among a set of actions are named, each with the actions it runs through', async () => {
    const seams = await started();
    const quiet: ActionDefinition = { id: 'quiet' };
    const loud: ActionDefinition = { id: 'loud', triggers: [{ message: 'again', do: [{ emit: { channel: 'again' } }] }] };
    expect(seams.endlessChains({ quiet })).toEqual([]);
    expect(seams.endlessChains({ quiet, loud })).toEqual([{ path: 'again —emit (loud)→ again', through: ['loud'] }]);
  });
});

describe('the features — a credential of a feature’s own', () => {
  const nobody = async (): Promise<{ refused: { status: 401; error: string; message: string } }> => ({ refused: { status: 401, error: 'refused', message: 'No.' } });

  it('is registered under the prefix its tokens carry, one for each feature that has one', async () => {
    const reading = (name: string, prefix: string): Feature => ({ name, start: (seams) => seams.registerCredential(prefix, nobody) });
    const { start, deps } = await world([reading('keys', 'ik_'), reading('hooks', 'wh_')]);
    await start();
    expect(deps.registered.credentials.map((credential) => credential.prefix)).toEqual(['ik_', 'wh_']);
  });
});

const TAGS: SeedEntry = { fingerprint: 'tagging/all', dsl: { from: ['tags'], fields: ['tags.id'], limit: 10 } };
const NOTES: SeedEntry = { fingerprint: 'probe/notes', dsl: { from: ['notes'], fields: ['notes.id', 'notes.body'], limit: 10 } };

describe("the features — a feature's own entries", () => {
  it('reach the tables that feature named as its own', async () => {
    const tagging = keeping('tagging');
    const { start } = await world([{ ...tagging.feature, tables: { names: ['tags'] } }]);
    await start();
    const replay = await tagging.seams().ownEntries([TAGS]);
    expect(await replay('tagging/all', {})).toEqual([{ id: 1, body: 'first' }]);
  });

  it('a feature that names no table reads none: an entry over a table of the app is refused when it is handed over', async () => {
    const probe = keeping('probe');
    const { start } = await world([probe.feature]);
    await start();
    await expect(probe.seams().ownEntries([NOTES])).rejects.toThrow(
      /^moss: the feature "probe" handed over an entry that reads or writes a table that is not its own: "probe\/notes"\. Its own entries run outside the app's policy, so they reach no table, because it names none as its own\./,
    );
  });

  it("one feature's seams do not reach another feature's table", async () => {
    const tagging = keeping('tagging');
    const probe = keeping('probe');
    const { start } = await world([{ ...tagging.feature, tables: { names: ['tags'] } }, { ...probe.feature, tables: { names: ['notes'] } }]);
    await start();
    await expect(probe.seams().ownEntries([TAGS])).rejects.toThrow(/the feature "probe" handed over an entry that reads or writes a table that is not its own: "tagging\/all"/);
    await expect(tagging.seams().ownEntries([NOTES])).rejects.toThrow(/the feature "tagging" handed over an entry/);
  });
});

const roster: ActionDefinition = { id: 'ext.desk.belts.roster' };
const checkout: ActionDefinition = { id: 'ext.desk.pay.checkout' };

describe("the features — a feature's set of actions", () => {
  it('is its own: the seam names no set, and what one feature hands over leaves another feature\'s set alone', async () => {
    const belts = keeping('belts');
    const pay = keeping('pay');
    const { start, running } = await world([belts.feature, pay.feature]);
    await start();
    belts.seams().replaceActions({ [roster.id]: roster });
    pay.seams().replaceActions({ [checkout.id]: checkout });
    expect(Object.keys(running.actions())).toEqual(['home', roster.id, checkout.id]);
    pay.seams().replaceActions({});
    expect(Object.keys(running.actions())).toEqual(['home', roster.id]);
  });

  it('is not the app\'s to replace: handing one over under its name throws, naming whose it is', async () => {
    const belts = keeping('belts');
    const { start, running } = await world([belts.feature]);
    await start();
    belts.seams().replaceActions({ [roster.id]: roster });
    expect(() => running.replace('belts', {})).toThrow(/^moss: the set "belts" is the feature "belts"'s, and only its owner replaces it\./);
    expect(Object.keys(running.actions())).toEqual(['home', roster.id]);
  });

  it('is read again through the loader that feature named, when another process says something changed', async () => {
    const belts = keeping('belts');
    const { start, deps } = await world([belts.feature]);
    await start();
    const rows: { now: Record<string, ActionDefinition> } = { now: { [roster.id]: roster } };
    belts.seams().setActionsLoader(async () => rows.now);
    await expect(startFeatures([keeping('belts').feature], deps)).rejects.toThrow(/^moss: the set "belts" is the feature "belts"'s, and the feature "belts" claims it too\./);
  });
});
