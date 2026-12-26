import { describe, it, expect } from 'vitest';
import { scopeGrants } from '@niscorp/vex';
import type { ScopeBehaviors } from '@niscorp/vex';
import type { Charter } from '@niscorp/charter';
import { verifyApp } from '../src/manifest';

const own = { match: 'person', to: 'userId' };
const taught = { match: 'teacher_id', to: 'userId' };
const tenant = { match: 'studio', to: 'studioId' };

const charter: Charter = {
  public: { data: ['hours.read'] },
  member: { data: ['visits.read', 'hours.read'], scoping: 'own' },
  teacher: { data: ['visits.read'], scoping: 'taught' },
  desk: { data: ['visits.read', 'visits.write.delete'] },
  mailer: { data: ['letters.read'] },
};
const visits: ScopeBehaviors = { visits: { default: { read: [], delete: [] }, own: { read: [own] }, taught: { read: [taught] } } };

const report = (over: { behaviors?: ScopeBehaviors; wearable?: string[][]; charter?: Charter }, views: { name: string; reads: string[] }[] = []) =>
  verifyApp({ charter, actions: {}, wearable: [['member'], ['teacher'], ['desk']], behaviors: visits, ...over }, [...scopeGrants(['visits', 'hours', 'letters']), ...views.map(({ name }) => `${name}.read`)], views);

describe('a table people hold that the behaviors do not name', () => {
  it('is said in one line with the roles that hold it, and is in the report; one only a role nobody wears holds is not', () => {
    const { rowRules, said, errors } = report({});
    expect(rowRules.open).toEqual([{ table: 'hours', roles: ['member', 'public'] }]);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('a table people hold, so they reach every row: hours (member, public).');
    expect(errors).toEqual([]);
  });

  it('is not said of a table people may only insert into: no row of it is read, changed or deleted', () => {
    const { rowRules } = report({ charter: { ...charter, public: { data: ['letters.write.insert'] }, member: { data: ['visits.read'], scoping: 'own' } } });
    expect(rowRules.open).toEqual([]);
  });

  it('is not said once it is named as open, with `{ default: {} }`', () => {
    const { rowRules, said } = report({ behaviors: { ...visits, hours: { default: {} } } });
    expect(rowRules.open).toEqual([]);
    expect(said).toEqual([]);
  });

  it('is not said in an app that writes no row rules', () => {
    expect(verifyApp({ charter, actions: {} }, scopeGrants(['visits', 'hours'])).said).toEqual([]);
    expect(report({ behaviors: {} }).rowRules).toEqual({ open: [], clashes: [] });
  });

  it('counts every role where the app does not say what is worn', () => {
    const { rowRules } = verifyApp({ charter, actions: {}, behaviors: visits }, scopeGrants(['visits', 'hours', 'letters']));
    expect(rowRules.open.map(({ table }) => table)).toEqual(['hours', 'letters']);
  });

  it('leaves a view to the line that is about views', () => {
    const { rowRules, said } = report({ behaviors: { ...visits, hours: { default: {} } }, charter: { ...charter, member: { data: ['faces.read'], scoping: 'own' } } }, [{ name: 'faces', reads: ['visits'] }]);
    expect(rowRules.open).toEqual([]);
    expect(said).toEqual(['member reads faces, a view over visits, which it is not granted.']);
  });
});

describe('two roles one person can wear', () => {
  const clashes = (wearable: string[][], behaviors: ScopeBehaviors = visits) => report({ wearable, behaviors }).rowRules.clashes;

  it('whose rules reach different rows are said, once, in whatever order they are worn', () => {
    const { rowRules, said } = report({ wearable: [['member', 'teacher'], ['teacher', 'member']], behaviors: { ...visits, hours: { default: {} } } });
    expect(rowRules.clashes).toEqual([{ table: 'visits', phase: 'read', roles: ['member', 'teacher'] }]);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('visits.read (member + teacher)');
  });

  it('are said too where one has fewer rules, and they are not among the other’s', () => {
    const uneven: ScopeBehaviors = { visits: { default: { read: [] }, own: { read: [own] }, taught: { read: [tenant, taught] } } };
    expect(clashes([['member', 'teacher']], uneven)).toHaveLength(1);
  });

  it('are each said where three have rules of their own', () => {
    const three: ScopeBehaviors = { visits: { ...visits['visits'], default: { read: [tenant] } } };
    const pairs = [['desk', 'member'], ['desk', 'teacher'], ['member', 'teacher']];
    expect(clashes([['teacher', 'desk', 'member']], three).map(({ roles }) => roles)).toEqual(pairs);
    expect(clashes([['member', 'teacher', 'desk']], three).map(({ roles }) => roles)).toEqual(pairs);
  });

  it('are not where one reaches all the other does, or nobody wears both, or a third role reaches everything', () => {
    const within: ScopeBehaviors = { visits: { default: { read: [tenant] }, own: { read: [tenant, own] }, taught: { read: [tenant, taught] } } };
    expect(clashes([['member', 'desk']], within)).toEqual([]);
    expect(clashes([['member'], ['teacher']])).toEqual([]);
    expect(clashes([['member', 'teacher', 'desk']])).toEqual([]);
  });
});
