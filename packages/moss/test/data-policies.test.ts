import { describe, it, expect } from 'vitest';
import { scopeGrants } from '@niscorp/vex';
import type { ScopeBehaviors, ScopePolicy } from '@niscorp/vex';
import type { Charter } from '@niscorp/charter';
import { memoKey } from '../src/identity';
import { createPolicies } from '../src/data/policy';

const charter: Charter = {
  public: [],
  viewer: { data: ['*.read'] },
  member: { data: ['bookings.read', 'bookings.write.insert'], scoping: 'personal' },
};

const tenant = { match: 'studio_id', to: 'studioId' };
const behaviors: ScopeBehaviors = {
  deals: { read: [tenant] },
  bookings: {
    default: { read: [tenant] },
    desk: { read: [tenant] },
    personal: { read: [tenant, { match: 'person_id', to: 'userId' }], insert: [{ set: 'person_id', to: 'userId' }] },
  },
};

const grants = scopeGrants(['bookings', 'deals']);

const who = (...roles: string[]) => ({ memoKey: memoKey(roles, undefined), roles });

const rulesOn = (policy: ScopePolicy, table: string, phase: 'read' | 'insert'): readonly unknown[] | undefined => {
  const entity = policy.entities[table];
  return entity === undefined || 'public' in entity || 'deny' in entity ? undefined : entity[phase];
};

describe('createPolicies — a scoping that is not a name', () => {
  it('reaches no rows, whether it is a number or null', () => {
    const odd: Charter = JSON.parse('{"counted":{"data":["bookings.read"],"scoping":5},"blank":{"data":["bookings.read"],"scoping":null}}');
    const policies = createPolicies({ charter: odd, behaviors, grants });
    for (const role of ['counted', 'blank']) expect(policies.of(who(role)).entities['bookings']).toBeUndefined();
  });
});

describe('createPolicies — the policy for a set of roles, kept', () => {
  it('compiles what the roles are granted, under the rules of their reach', () => {
    const policies = createPolicies({ charter, behaviors, grants });
    const viewer = policies.of(who('viewer'));
    expect(viewer.default).toBe('deny');
    expect(rulesOn(viewer, 'deals', 'read')).toEqual([tenant]);
    expect(rulesOn(viewer, 'deals', 'insert')).toBeUndefined();
    const member = policies.of(who('member'));
    expect(rulesOn(member, 'bookings', 'read')).toHaveLength(2);
    expect(rulesOn(member, 'bookings', 'insert')).toEqual([{ set: 'person_id', to: 'userId' }]);
    expect(rulesOn(member, 'deals', 'read')).toBeUndefined();
  });

  it('answers the same policy for the same set of roles, and compiles each set once', () => {
    const policies = createPolicies({ charter, behaviors, grants });
    const first = policies.of(who('viewer'));
    expect(policies.of(who('viewer'))).toBe(first);
    expect(policies.of(who('member'))).not.toBe(first);
  });

  it('two roles whose rules tie are under those of the one listed first, whoever asked before', () => {
    const own = { match: 'person_id', to: 'userId' };
    const taught = { match: 'teacher_id', to: 'userId' };
    const tied: Charter = { member: { data: ['bookings.read'], scoping: 'own' }, teacher: { data: ['bookings.read'], scoping: 'taught' } };
    const rules: ScopeBehaviors = { bookings: { default: { read: [own] }, own: { read: [own] }, taught: { read: [taught] } } };
    const askedInOrder = (...asked: string[][]): (readonly unknown[] | undefined)[] => {
      const policies = createPolicies({ charter: tied, behaviors: rules, grants });
      return asked.map((roles) => rulesOn(policies.of(who(...roles)), 'bookings', 'read'));
    };
    expect(askedInOrder(['member', 'teacher'], ['teacher', 'member'])).toEqual([[own], [taught]]);
    expect(askedInOrder(['teacher', 'member'], ['member', 'teacher'])).toEqual([[taught], [own]]);
  });

  it('keeps a policy at a reach by the roles and the reach', () => {
    const policies = createPolicies({ charter, behaviors, grants });
    const both = who('viewer', 'member');
    const personal = policies.atReach(both, 'personal');
    expect(policies.atReach(both, 'personal')).toBe(personal);
    const desk = policies.atReach(both, 'desk');
    expect(desk).not.toBe(personal);
    expect(rulesOn(personal, 'bookings', 'read')).toHaveLength(2);
    expect(rulesOn(desk, 'bookings', 'read')).toEqual([tenant]);
    expect(rulesOn(personal, 'deals', 'read')).toEqual([tenant]);
  });

  it('drops both when it is told to, so the next ask compiles again', () => {
    const policies = createPolicies({ charter, behaviors, grants });
    const own = policies.of(who('viewer'));
    const atReach = policies.atReach(who('viewer'), 'personal');
    policies.drop();
    expect(policies.of(who('viewer'))).not.toBe(own);
    expect(policies.of(who('viewer'))).toEqual(own);
    expect(policies.atReach(who('viewer'), 'personal')).not.toBe(atReach);
  });

  it('an app with no behaviors compiles the grants with no row rule', () => {
    const policies = createPolicies({ charter, grants });
    expect(rulesOn(policies.of(who('viewer')), 'deals', 'read')).toEqual([]);
  });
});
