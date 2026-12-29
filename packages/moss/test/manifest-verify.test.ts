import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { resolvePrincipal } from '@niscorp/charter';
import type { Charter } from '@niscorp/charter';
import { scopeGrants } from '@niscorp/vex';
import type { ActionDefinition, LayoutNode } from '@niscorp/nova';
import { candidateOf, refusalOf, verifyApp, verifyManifest } from '../src/manifest/verify';
import type { ManifestCandidate, ShippedManifest } from '../src/manifest/verify';
import { receiveManifest } from '../src/manifest';

const home: ActionDefinition = {
  id: 'home',
  triggers: [{ event: 'ui:click', ref: 'open', do: [{ push: { action: 'admin.panel' } }] }],
};
const panel: ActionDefinition = { id: 'admin.panel' };
const plain: LayoutNode = { component: 'Text', children: 'plain' };

const coherent: ManifestCandidate = {
  charter: {
    public: ['home'],
    admin: { actions: ['home', 'admin.panel'], data: ['deals.read'] },
  },
  actions: { home, 'admin.panel': panel },
  layouts: {},
  fragmentIds: new Set(),
  fragmentCalls: [],
  wearable: [['admin']],
  grants: scopeGrants(['deals']),
  entries: [{ fingerprint: 'deals/mine', dsl: { from: ['deals'], fields: ['deals.id'] }, reach: 'own' }],
  profiles: new Set(['own', 'studio']),
};

const naming = (ref: string): ActionDefinition => ({ id: 'panel', layout: { component: 'Stack', children: [{ component: 'Button', ref: 'action/pressed' }, { ref }] } });

describe('verifyManifest — a name under which moss keeps a layout is nobody’s to write', () => {
  const shipped = (panel: ActionDefinition, more: Partial<ShippedManifest> = {}): ShippedManifest => ({ charter: { public: ['home', 'panel'] }, actions: { home: { id: 'home' }, panel }, ...more });

  it('an action whose layout names one, its own or another’s, is not one that may be served', () => {
    const errors = (panel: ActionDefinition): string[] => verifyApp(shipped(panel), []).errors.map((error) => `${error.check}: ${error.detail}`);
    expect(errors(naming('action/panel'))).toEqual(['actions: "panel" names the layout "action/panel": a name beginning with "action/" is where the layout of that action is kept']);
    expect(errors(naming('action/home'))).toEqual(['actions: "panel" names the layout "action/home": a name beginning with "action/" is where the layout of that action is kept']);
    expect(errors({ id: 'panel', layout: 'action/home' })).toEqual(['actions: "panel" names the layout "action/home": a name beginning with "action/" is where the layout of that action is kept']);
    expect(errors(naming('frame'))).toEqual(['actions: "panel" names the layout "frame": "frame" is where the layout of the shell is kept']);
    expect(errors(naming('canvas/main'))).toEqual(['actions: "panel" names the layout "canvas/main": a name beginning with "canvas/" is where the layout of that canvas is kept']);
    expect(errors(naming('dock'))).toEqual([]);
    expect(errors(naming('frame.dock'))).toEqual([]);
  });

  it('a `ref` a component keeps in its props, and a node’s own, names no layout', () => {
    const panel: ActionDefinition = {
      id: 'panel',
      layout: { component: 'Tabs', ref: 'frame', props: { tabs: [{ label: 'Frame', ref: 'frame' }, { ref: 'canvas/main' }], anchor: { ref: 'action/home' } }, children: [{ ref: 'dock' }] },
    };
    expect(verifyApp(shipped(panel), []).errors).toEqual([]);
  });

  it('nor is a layout variant that names one', () => {
    const report = verifyApp(shipped({ id: 'panel' }, { charter: { public: { actions: ['home', 'panel'], layouts: ['panel.wide'] } }, layouts: { 'panel.wide': { action: 'panel', layout: { ref: 'action/home' } } } }), []);
    expect(report.errors.map((error) => `${error.check}: ${error.detail}`)).toEqual([
      'variants: layout variant "panel.wide" names the layout "action/home": a name beginning with "action/" is where the layout of that action is kept',
    ]);
  });
});

describe('verifyManifest — may this be served', () => {
  it('a coherent candidate refuses nothing and says nothing', () => {
    const report = verifyManifest(coherent);
    expect(report.errors).toEqual([]);
    expect(report.said).toEqual([]);
    expect(refusalOf(report, 'boot')).toBeUndefined();
    expect(refusalOf(report, 'refresh')).toBeUndefined();
  });

  it('carries the charter report whole: what warns and what each role cannot reach refuse nothing', () => {
    const report = verifyManifest({ ...coherent, actions: { ...coherent.actions, stray: { id: 'stray' } } });
    expect(report.errors).toEqual([]);
    expect(report.charter.warnings.map((warning) => warning.rule)).toEqual(['orphan']);
    expect(report.charter.perRole.find((entry) => entry.role === 'public')?.issues.join(' ')).toContain('admin.panel');
  });

  it('refuses a charter that is not sound: a deny that matches nothing', () => {
    const report = verifyManifest({ ...coherent, charter: { ...coherent.charter, admin: { allow: ['home', 'admin.panel'], deny: ['hmoe'] } } });
    expect(report.errors.map((error) => error.check)).toEqual(['charter']);
    expect(report.errors[0]?.detail).toMatch(/^dead-deny: role "admin" denies "hmoe"/);
  });

  it('refuses an entry whose reach names a profile no table offers, and says which exist', () => {
    const report = verifyManifest({ ...coherent, profiles: new Set(['studio']) });
    expect(report.errors).toEqual([
      { check: 'reach', detail: 'deals/mine declares reach "own"' },
      { check: 'reach', detail: 'known profiles: studio' },
    ]);
    expect(verifyManifest({ ...coherent, entries: [{ fingerprint: 'deals/all', dsl: { from: ['deals'], fields: ['deals.id'] } }], profiles: new Set() }).errors).toEqual([]);
  });

  it('refuses an entry that writes a column from a scope value the policy binds, userId always', () => {
    const writing = (key: string): ManifestCandidate['entries'] => [
      { fingerprint: 'deals/archive', mutation: { op: 'update', table: 'deals', set: { owner_id: { $scope: key } }, where: { eq: ['deals.id', { $context: 'id' }] } } },
    ];
    const behaviors = { deals: { own: { read: [{ match: 'studio_id', to: 'studioId' }] } } };
    expect(verifyManifest({ ...coherent, entries: writing('userId') }).errors).toEqual([
      {
        check: 'identity',
        detail: 'deals/archive: "deals.owner_id" is written from the scope\'s "userId", which the policy binds: who a row belongs to is written by a set rule, never by an entry',
      },
    ]);
    expect(verifyManifest({ ...coherent, entries: writing('studioId'), behaviors }).errors.map((error) => error.check)).toEqual(['identity']);
    expect(verifyManifest({ ...coherent, entries: writing('now'), behaviors }).errors).toEqual([]);
    const unparsed = [{ fingerprint: 'deals/broken', mutation: { op: 'update', table: 'deals' } }] as unknown as ManifestCandidate['entries'];
    expect(verifyManifest({ ...coherent, entries: unparsed }).errors).toEqual([]);
    expect(refusalOf(verifyManifest({ ...coherent, entries: writing('userId') }), 'boot')).toMatch(/^Entries write a column from a scope value the policy binds — refusing to serve:\n {2}deals\/archive: /);
  });

  it('refuses layout variants no principal could be served', () => {
    const ghost = verifyManifest({ ...coherent, layouts: { 'ghost.dense': { action: 'ghost', layout: plain } } });
    expect(ghost.errors).toEqual([{ check: 'variants', detail: 'layout variant "ghost.dense" reshapes unknown action "ghost"' }]);

    const two = verifyManifest({
      ...coherent,
      charter: { ...coherent.charter, admin: { actions: ['home', 'admin.panel'], layouts: ['home.*'] } },
      layouts: { 'home.dense': { action: 'home', layout: plain }, 'home.wide': { action: 'home', layout: plain } },
    });
    expect(two.errors.map((error) => error.check)).toEqual(['variants', 'variants']);
    expect(two.errors[0]?.detail).toContain('role "admin" holds 2 variants of "home"');
    expect(two.errors[1]?.detail).toContain('the combination [admin]');
  });

  it('says a chain of steps that never ends, and still serves', () => {
    const loop: ActionDefinition = { id: 'loop', triggers: [{ message: 'x', do: [{ emit: { channel: 'x' } }] }] };
    const report = verifyManifest({ ...coherent, charter: { ...coherent.charter, public: ['home', 'loop'] }, actions: { ...coherent.actions, loop } });
    expect(report.errors).toEqual([]);
    expect(report.said).toEqual(['a chain of steps that never ends: x —emit (loop)→ x — nova stops it at its budget when it runs (RUNAWAY_CHAIN)']);
  });

  const unread = (text: string): ActionDefinition => JSON.parse(text);

  it('refuses a definition nova does not read, naming the action and what is wrong with it', () => {
    const typo = unread('{"id":"admin.panel","tittle":"A typo"}');
    const noTriggers = unread('{"id":"home","triggers":"none"}');
    const report = verifyManifest({ ...coherent, actions: { home: noTriggers, 'admin.panel': typo } });
    expect(report.errors.filter((error) => error.check === 'actions')).toEqual([
      { check: 'actions', detail: expect.stringMatching(/^"home" is not an action nova reads: triggers: /) },
      { check: 'actions', detail: '"admin.panel" is not an action nova reads: (root): Unrecognized key: "tittle"' },
    ]);
    expect(report.errors[0]?.check).toBe('actions');
    expect(refusalOf(report, 'boot')).toMatch(/^Actions are not ones nova reads — refusing to serve:\n {2}"home" is not an action nova reads: triggers: /);
    expect(refusalOf(report, 'refresh')).toMatch(/^Refresh refused — actions nova does not read:\n {2}"home" is not an action nova reads/);
  });

  it('a definition nested too deep to be read is refused the same way, and nothing throws', () => {
    const deep = unread(`{"id":"home","layout":${'{"component":"Stack","children":['.repeat(5000)}"x"${']}'.repeat(5000)}}`);
    const report = verifyManifest({ ...coherent, actions: { ...coherent.actions, home: deep } });
    expect(report.errors[0]).toEqual({ check: 'actions', detail: expect.stringMatching(/^"home" is not an action nova reads: /) });
  });
});

describe('verifyManifest — a function an action calls is one granted by the roles of whoever is granted the action', () => {
  const closing: ActionDefinition = { id: 'deals.close', endpoints: { close: { fn: 'deals.close' } } };
  const exporting: ActionDefinition = { id: 'deals.export', endpoints: { run: { fn: 'deals.export' } } };
  const errorsOf = (app: ShippedManifest): string[] => verifyApp(app, []).errors.filter((error) => error.check === 'functions').map((error) => error.detail);
  const app = (charter: ShippedManifest['charter'], more: Partial<ShippedManifest> = {}): ShippedManifest => ({
    charter,
    actions: { 'deals.close': closing, 'deals.export': exporting },
    wearable: [['member'], ['member', 'auditor']],
    ...more,
  });

  it('refuses the boot, and lists per combination of roles somebody wears each call their functions do not grant', () => {
    expect(errorsOf(app({ member: { actions: ['deals.*'], functions: ['deals.export'] }, auditor: { actions: [] } }))).toEqual([
      '"member" hold "deals.close", which calls "deals.close": their functions do not grant it',
      '"member", "auditor" hold "deals.close", which calls "deals.close": their functions do not grant it',
    ]);
  });

  it('a call one role of a combination grants is granted to the combination, and each role is checked on its own too, as the variant check reads it', () => {
    expect(errorsOf(app({ member: { actions: ['deals.*'], functions: ['deals.export'] }, auditor: { actions: [], functions: ['deals.close'] } }, { wearable: [['member', 'auditor']] }))).toEqual([
      '"member" hold "deals.close", which calls "deals.close": their functions do not grant it',
    ]);
  });

  it('once the app’s functions are known, a call to one it does not have is refused, in an action and in a fragment; a templated name is not read', () => {
    const saving: ActionDefinition = { id: 'deals.save', data: { saveFn: 'deals.export' }, endpoints: { save: { fn: '{{$.saveFn}}' } } };
    const sheet = { kind: 'fragment' as const, id: 'sheet', layout: { slot: 'body' }, endpoints: { close: { fn: 'sheet.close' } } };
    const shipped = app({ member: { actions: ['deals.*'], functions: ['*'] } }, { wearable: [['member']], actions: { 'deals.close': closing, 'deals.save': saving }, shell: { canvases: [], fragments: { sheet } } });
    const candidate = candidateOf(shipped, { actions: shipped.actions, entries: [] }, []);

    expect(verifyManifest(candidate).errors.filter((error) => error.check === 'functions')).toEqual([]);
    expect(verifyManifest({ ...candidate, functionIds: new Set(['deals.export']) }).errors.filter((error) => error.check === 'functions').map((error) => error.detail)).toEqual([
      '"deals.close" calls "deals.close", which the app has no function of',
      'the fragment "sheet" calls "sheet.close", which the app has no function of',
    ]);
  });

  it('a function whose name is worked out when it is called, from the action’s data, is not read at boot: the shell’s map decides', () => {
    const saving: ActionDefinition = { id: 'deals.save', data: { saveFn: 'deals.export' }, endpoints: { save: { fn: '{{$.saveFn}}' } } };
    expect(errorsOf(app({ member: { actions: ['deals.*'], functions: ['deals.*'] } }, { wearable: [['member']], actions: { 'deals.save': saving } }))).toEqual([]);
  });

  it('two shells that ship a fragment under one id are each read', () => {
    const sheet = (fn: string) => ({ kind: 'fragment' as const, id: 'sheet', layout: { slot: 'body' }, endpoints: { close: { fn } } });
    expect(
      errorsOf(app({ member: { actions: ['deals.export'], functions: ['deals.export'] } }, {
        wearable: [['member']],
        shell: { canvases: [], fragments: { sheet: sheet('a.close') } },
        pages: { about: { path: '/about', canvases: [], fragments: { sheet: sheet('b.close') } } },
      })),
    ).toEqual([
      '"member" hold the fragment "sheet", which any of them may wear, which calls "a.close": their functions do not grant it',
      '"member" hold the fragment "sheet", which any of them may wear, which calls "b.close": their functions do not grant it',
    ]);
  });

  it('a glob grants as it does for the other sections, and `*` allows every function, which is said', () => {
    expect(errorsOf(app({ member: { actions: ['deals.*'], functions: ['deals.*'] }, auditor: { actions: [] } }))).toEqual([]);
    const report = verifyApp(app({ member: { actions: ['deals.*'], functions: ['*'] }, auditor: { actions: [] } }), []);
    expect(report.errors).toEqual([]);
    expect(report.said).toContain(`role "member" allows every function ('*'): the generated actions of the people who hold it, or a role that extends it, may call any it does not deny`);
  });

  it('the roles somebody has that nobody assigned are checked too: `public`', () => {
    expect(errorsOf(app({ public: ['deals.export'], member: { actions: ['deals.*'], functions: ['deals.*'] } }, { wearable: [['member']] }))).toEqual([
      '"public" hold "deals.export", which calls "deals.export": their functions do not grant it',
    ]);
  });

  it('a fragment a shell ships may be worn by any action, so its calls are checked against every combination that has one', () => {
    const shell = { canvases: [], fragments: { sheet: { kind: 'fragment' as const, id: 'sheet', layout: { slot: 'body' }, endpoints: { close: { fn: 'sheet.close' } } } } };
    expect(errorsOf(app({ member: { actions: ['deals.export'], functions: ['deals.export'] } }, { wearable: [['member']], shell }))).toEqual([
      '"member" hold the fragment "sheet", which any of them may wear, which calls "sheet.close": their functions do not grant it',
    ]);
  });
});

describe('verifyApp — the check boot runs, for an app that is not booted', () => {
  const app: ShippedManifest = {
    charter: { public: ['home'], admin: { actions: ['home', 'admin.panel'], data: ['deals.read'], layouts: ['home.*'] }, auditor: { actions: ['home'], layouts: ['home.wide'] } },
    assignments: { usr_1: ['admin'], usr_2: ['auditor'] },
    actions: { home, 'admin.panel': panel },
    layouts: { 'home.dense': { action: 'home', layout: plain } },
    behaviors: { deals: { own: { read: [{ match: 'owner_id', to: 'userId' }] }, default: {} } },
    entries: [{ fingerprint: 'deals/mine', dsl: { from: ['deals'], fields: ['deals.id'] }, reach: 'own' }],
  };
  const grants = scopeGrants(['deals']);

  it('answers what a boot of that app would: nothing refuses, and the charter report rides along', () => {
    const report = verifyApp(app, grants);
    expect(report.errors).toEqual([]);
    expect(report.charter.perRole.map((entry) => entry.role)).toEqual(['public', 'admin', 'auditor']);
    expect(report.charter.warnings.map((warning) => warning.rule)).toEqual(['dead-allow']);
  });

  it('refuses what a boot refuses, each under the check that found it', () => {
    expect(verifyApp({ ...app, behaviors: {} }, grants).errors).toEqual([
      { check: 'reach', detail: 'deals/mine declares reach "own"' },
      { check: 'reach', detail: 'known profiles: (none)' },
    ]);
    const denies = { ...app, charter: { ...app.charter, auditor: { actions: ['home'], layouts: ['home.wide'], data: { allow: ['*.read'], deny: ['deals.read'] } } } };
    expect(verifyApp(denies, grants).errors).toEqual([]);
    expect(verifyApp(denies, scopeGrants(['leads'])).errors.map((error) => `${error.check} ${error.detail.split(':')[0]}`)).toEqual(['charter dead-deny']);
    const both = verifyApp({ ...app, layouts: { ...app.layouts, 'home.wide': { action: 'home', layout: plain } }, assignments: { usr_1: ['admin', 'auditor'] } }, grants);
    expect(both.errors.map((error) => error.check)).toContain('variants');
    expect(both.errors.find((error) => error.detail.includes('the combination [admin, auditor]'))?.detail).toContain('holds 2 variants of "home"');
  });

  it('a key the charter does not read, or a string where a list belongs, does not refuse the boot and is said by it', () => {
    const charter: ShippedManifest['charter'] = JSON.parse('{"public":["home"],"admin":{"allow":["*"],"denny":["admin.panel"]},"auditor":{"actions":"home"}}');
    const report = verifyApp({ ...app, charter, layouts: {} }, grants);
    expect(report.errors).toEqual([]);
    expect(report.said).toEqual([
      'charter: role "admin" has the key "denny", which the charter does not read: what it lists does not apply',
      'charter: role "auditor": "actions" is the string "home", which grants nothing: a section is a list of globs or { allow, deny }',
    ]);
  });
});

describe('refusalOf — the sentence a refusal is thrown with', () => {
  const broken: ManifestCandidate = {
    ...coherent,
    charter: { ...coherent.charter, admin: { allow: ['home', 'admin.panel'], deny: ['hmoe'] } },
    layouts: { 'ghost.dense': { action: 'ghost', layout: plain } },
    profiles: new Set(),
  };

  it('a boot says it serves nothing; a change says it was refused', () => {
    const report = verifyManifest(broken);
    expect(refusalOf(report, 'boot')).toBe(
      'Charter is incoherent — refusing to serve:\n  dead-deny: role "admin" denies "hmoe" (actions) which matches nothing — silent means unprotected',
    );
    expect(refusalOf(report, 'refresh')).toBe(
      'Refresh refused — charter incoherent over the new artifacts:\n  dead-deny: role "admin" denies "hmoe" (actions) which matches nothing — silent means unprotected',
    );
  });

  it('names one check at a time, the first that failed', () => {
    const report = verifyManifest(broken);
    expect([...new Set(report.errors.map((error) => error.check))]).toEqual(['charter', 'reach', 'variants']);
    expect(refusalOf(report, 'boot')).not.toContain('reach');

    const reach = verifyManifest({ ...broken, charter: coherent.charter });
    expect(refusalOf(reach, 'boot')).toBe('Entries declare a reach no table offers — refusing to serve:\n  deals/mine declares reach "own"\n  known profiles: (none)');
    expect(refusalOf(reach, 'refresh')).toBe('Refresh refused — entries declare a reach no table offers:\n  deals/mine declares reach "own"\n  known profiles: (none)');

    const variants = verifyManifest({ ...coherent, layouts: broken.layouts });
    expect(refusalOf(variants, 'boot')).toBe('Layout variants are incoherent — refusing to serve:\n  layout variant "ghost.dense" reshapes unknown action "ghost"');
    expect(refusalOf(variants, 'refresh')).toBe('Refresh refused — layout variants incoherent:\n  layout variant "ghost.dense" reshapes unknown action "ghost"');
  });
});

describe('verifyManifest — a function’s grants are read for each combination of roles as if it were the only one', () => {
  let seed = 11;
  const under = (limit: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * limit);
  };
  const some = (from: readonly string[]): string[] => from.filter(() => under(3) === 0);
  const ROLES = ['public', 'member', 'teacher', 'owner', 'agent'];
  const IDS = ['a.one', 'a.two', 'b.one', 'b.two', 'c'];
  const FNS = ['pay.now', 'pay.later', 'mail', 'export'];
  const section = (from: readonly string[], globs: readonly string[]): { allow: string[]; deny: string[] } => ({ allow: some([...from, ...globs, '*']), deny: some(from) });
  const roleOf = (role: string): Charter[string] => {
    // `ghost` is no role, and a role may be reached from itself: both are refused where they are resolved.
    const composed = { extends: some([...ROLES, 'ghost']).filter((other) => other !== role && under(2) === 0), without: some(ROLES).filter((other) => other !== role && under(3) === 0) };
    return { ...composed, actions: section(IDS, ['a.*', '*.one']), functions: section(FNS, ['pay.*']) };
  };
  const byCombination = ({ charter, actions, fragmentCalls, wearable }: ManifestCandidate): string[] => {
    const errors = new Set<string>();
    const combinations = new Map([...Object.keys(charter).map((role) => [role]), ...wearable, ['public']].map((roles) => [[...roles].sort().join('\0'), roles]));
    for (const roles of combinations.values()) {
      const held = ((): ReadonlySet<string> => {
        try {
          return resolvePrincipal(charter, Object.keys(actions), roles, 'actions');
        } catch {
          return new Set();
        }
      })();
      if (held.size === 0) continue;
      const calls = [
        ...[...held].flatMap((id) => Object.values(actions[id]?.endpoints ?? {}).flatMap((endpoint) => ('fn' in endpoint ? [{ by: `"${id}"`, fn: endpoint.fn }] : []))),
        ...fragmentCalls.flatMap(({ id, calls: fns }) => fns.map((fn) => ({ by: `the fragment "${id}", which any of them may wear`, fn }))),
      ];
      const granted = resolvePrincipal(charter, calls.map((call) => call.fn), roles, 'functions');
      for (const { by, fn } of calls) {
        if (!granted.has(fn)) errors.add(`${roles.map((role) => `"${role}"`).join(', ')} hold ${by}, which calls "${fn}": their functions do not grant it`);
      }
    }
    return [...errors];
  };

  it('a thousand charters are refused for the same calls, in the same words and order', () => {
    let found = 0;
    for (let round = 0; round < 1000; round += 1) {
      const candidate: ManifestCandidate = {
        ...coherent,
        charter: Object.fromEntries(ROLES.map((role) => [role, roleOf(role)])),
        actions: Object.fromEntries(IDS.map((id) => [id, { id, endpoints: Object.fromEntries(some(FNS).map((fn) => [fn, { fn }])) }])),
        fragmentCalls: [{ id: 'sheet', calls: some(FNS) }],
        wearable: [some(ROLES), some(ROLES), ROLES].filter((roles) => roles.length > 0),
      };
      const errors = verifyManifest(candidate).errors.filter((error) => error.check === 'functions').map((error) => error.detail);
      expect(errors).toEqual(byCombination(candidate));
      found += errors.length;
    }
    expect(found).toBeGreaterThan(1000);
  });
});

describe('verifyManifest — an action that was received is found the same as before', () => {
  const shipped = (): ShippedManifest => ({
    charter: { public: { actions: ['home', 'loop'] }, admin: { actions: ['*'], functions: ['deals.export'] } },
    actions: {
      home: { ...home, layout: { component: 'Text', children: 'home' } },
      'admin.panel': { ...panel, endpoints: { pay: { fn: 'pay.now' } } },
      loop: { id: 'loop', triggers: [{ message: 'x', do: [{ emit: { channel: 'x' } }] }] },
      kept: naming('action/home'),
    },
  });

  it('the report of what was received is the report of the same app before', () => {
    const app = shipped();
    const before = verifyApp(app, []);
    expect(before.errors.map((error) => error.check)).toEqual(['actions', 'functions']);
    receiveManifest(app);
    expect(verifyApp(app, [])).toEqual(before);
    expect(verifyApp(app, [])).toEqual(before);
  });

  it('only that very object is known: a changed copy of it, and one that was never received, are read each time', () => {
    const app = shipped();
    receiveManifest(app);
    const { home: received } = app.actions;
    const copy = { ...received, layout: { ref: 'frame' } } as ActionDefinition;
    const errorsOf = (definition: ActionDefinition): string[] => verifyApp({ charter: { public: ['panel'] }, actions: { panel: definition } }, []).errors.map((error) => error.check);
    expect(errorsOf({ ...copy, id: 'panel' })).toEqual(['actions']);
    const changing: ActionDefinition = { id: 'panel' };
    expect(errorsOf(changing)).toEqual([]);
    Object.assign(changing, { triggers: 'none' });
    expect(errorsOf(changing)).toEqual(['actions']);
  });

  it('an action listed as `__proto__`, which the manifest’s own schema passes over, is still read', () => {
    const app: ShippedManifest = { charter: { public: ['home'] }, actions: JSON.parse('{"home":{"id":"home"},"__proto__":{"id":"p","triggers":"none"}}') };
    receiveManifest(app);
    expect(verifyApp(app, []).errors.map((error) => error.detail)).toEqual([expect.stringMatching(/^"__proto__" is not an action nova reads/)]);
  });

  it('one that is not all plain data can still change, and is read each time', () => {
    class Drawn {
      component: string | undefined = 'Text';
      ref: string | undefined = undefined;
    }
    const layout = new Drawn();
    const app: ShippedManifest = { charter: { public: ['panel'] }, actions: { panel: { id: 'panel', layout: layout as unknown as LayoutNode } } };
    receiveManifest(app);
    expect(verifyApp(app, []).errors).toEqual([]);
    delete (layout as Partial<Drawn>).component;
    layout.ref = 'frame';
    expect(verifyApp(app, []).errors.map((error) => error.detail)).toEqual([expect.stringContaining('names the layout "frame"')]);
  });

  it('nor is a getter, or what a hidden property holds, taken for something that stays', () => {
    const now: { getter: object; hidden: Record<string, unknown> } = { getter: { component: 'Text' }, hidden: { component: 'Text' } };
    const app: ShippedManifest = {
      charter: { public: ['*'] },
      actions: {
        getter: { id: 'getter', get layout() { return now.getter as LayoutNode; } },
        hidden: Object.defineProperty({ id: 'hidden' }, 'layout', { value: now.hidden }),
      },
    };
    receiveManifest(app);
    expect(verifyApp(app, []).errors).toEqual([]);
    now.getter = { ref: 'frame' };
    delete now.hidden['component'];
    now.hidden['ref'] = 'frame';
    expect(verifyApp(app, []).errors.map((error) => error.detail)).toEqual([expect.stringMatching(/getter.*names the layout "frame"/), expect.stringMatching(/hidden.*names the layout "frame"/)]);
  });

  it('nor is an array of a class of its own', () => {
    let row: LayoutNode = { component: 'Text' };
    class Rows extends Array<LayoutNode> {
      override flatMap<Out>(each: (node: LayoutNode, at: number, rows: LayoutNode[]) => Out | readonly Out[]): Out[] {
        return [row].flatMap(each);
      }
      override *[Symbol.iterator](): ArrayIterator<LayoutNode> {
        yield row;
      }
    }
    const app: ShippedManifest = { charter: { public: ['panel'] }, actions: { panel: { id: 'panel', layout: { component: 'Box', children: new Rows() } } } };
    receiveManifest(app);
    expect(verifyApp(app, []).errors).toEqual([]);
    row = { ref: 'frame' };
    expect(verifyApp(app, []).errors.map((error) => error.detail)).toEqual([expect.stringContaining('names the layout "frame"')]);
  });

  it('one whose `input` is a JSON schema made by zod is read once', () => {
    let reads = 0;
    const layout = new Proxy({ component: 'Text' }, { get: (target, key) => ((reads += 1), Reflect.get(target, key)) });
    const app: ShippedManifest = { charter: { public: ['panel'] }, actions: { panel: { id: 'panel', input: z.toJSONSchema(z.object({ id: z.string() })), layout } } };
    receiveManifest(app);
    verifyApp(app, []);
    reads = 0;
    verifyApp(app, []);
    expect(reads).toBe(0);
  });

  it('one that is no object is refused in words, also under `__proto__`', () => {
    const app: ShippedManifest = { charter: { public: ['home'] }, actions: JSON.parse('{"home":{"id":"home"},"__proto__":null}') };
    receiveManifest(app);
    expect(verifyApp(app, []).errors.map((error) => error.detail)).toEqual([expect.stringMatching(/^"__proto__" is not an action nova reads/)]);
  });
});
