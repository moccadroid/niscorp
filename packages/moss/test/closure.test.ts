import { describe, it, expect } from 'vitest';
import { ActionDefinitionSchema, auditAction, collectChannels } from '@niscorp/nova';
import type { ActionDefinition } from '@niscorp/nova';
import { auditClosure } from '../src/manifest/verify';

const home: ActionDefinition = {
  id: 'home',
  triggers: [{ event: 'ui:click', ref: 'open', do: [{ push: { action: 'crm.deals' } }] }],
};
const deals: ActionDefinition = { id: 'crm.deals' };
const orphanPush: ActionDefinition = {
  id: 'stray',
  triggers: [{ event: 'ui:click', ref: 'go', do: [{ push: { action: 'does.not.exist' } }] }],
};

describe('closure — the per-role wiring audit', () => {
  const audit = auditClosure({ home, 'crm.deals': deals, stray: orphanPush });

  it('a closure whose push targets are all present is clean', () => {
    expect(audit(['home', 'crm.deals'])).toEqual([]);
  });

  it('a push to a target outside the granted set is a closure break', () => {
    const issues = audit(['stray']);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.join(' ')).toContain('does.not.exist');
  });

  it('the same target becomes reachable once granted alongside', () => {
    expect(audit(['home', 'crm.deals'])).toEqual([]);
    expect(audit(['home']).join(' ')).toContain('crm.deals');
  });

  it('an unknown granted id simply contributes nothing', () => {
    expect(audit(['ghost'])).toEqual([]);
  });
});

// What the auditor was before it read the steps alone: nova's whole audit, per role, over the layouts too.
const wholeAudit =
  (definitions: Readonly<Record<string, ActionDefinition>>) =>
  (ids: readonly string[]): string[] => {
    const granted = ids.flatMap((id) => (definitions[id] === undefined ? [] : [definitions[id]]));
    const catalog = granted.map((definition) => ({ id: definition.id, input: definition.input ?? {} }));
    const channels = granted.flatMap((definition) => {
      const { emits, listens } = collectChannels(definition);
      return [...emits, ...listens];
    });
    return granted.flatMap((definition) =>
      auditAction(definition, { catalog, channels })
        .issues.filter((issue) => issue.includes('which is not in the catalog') && !issue.includes('{{'))
        .map((issue) => `${definition.id}: ${issue}`),
    );
  };

describe('closure — what it finds is what nova’s whole audit finds', () => {
  const targets = ['a', 'b', 'c.one', 'c.two', 'nowhere', '{{$.next}}'];
  let seed = 7;
  const under = (limit: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * limit);
  };
  const target = (): string => targets[under(targets.length)] ?? 'a';
  const step = (depth: number): Record<string, unknown> => {
    const kind = under(6);
    if (kind === 0) return { push: { action: target(), input: { stray: 1 } } };
    if (kind === 1) return { replace: { action: target() } };
    if (kind === 2) return { resetTo: { action: target() } };
    if (kind === 3) return { emit: { channel: target() } };
    if (kind === 4 && depth < 3) return { call: 'save', onSuccess: [step(depth + 1)], onError: [step(depth + 1), step(depth + 1)] };
    return { set: 'missing', value: { push: { action: 'nowhere' } } };
  };
  const action = (id: string): ActionDefinition =>
    ActionDefinitionSchema.parse({
      id,
      data: { rows: [] },
      layout: { component: 'Button', ref: 'go', children: '{{$.absent}}' },
      endpoints: { save: { fn: 'save', target: 'nothing' } },
      triggers: [{ event: 'ui:click', ref: 'go', do: [step(0), step(0)] }, { message: 'x', do: [step(0)] }],
      lifecycle: { mount: [step(0)] },
    });

  it('for a thousand sets of actions, each with every id granted and with some', () => {
    let found = 0;
    for (let round = 0; round < 1000; round += 1) {
      const definitions = Object.fromEntries(['a', 'b', 'c.one', 'c.two'].map((id) => [id, action(id)]));
      for (const granted of [Object.keys(definitions), Object.keys(definitions).filter(() => under(2) === 0)]) {
        const issues = auditClosure(definitions)(granted);
        expect(issues).toEqual(wholeAudit(definitions)(granted));
        found += issues.length;
      }
    }
    expect(found).toBeGreaterThan(1000);
  });
});
