import { resolvePrincipal, resolveScoping } from '@niscorp/charter';
import type { Charter } from '@niscorp/charter';
import { createScopePolicy } from '@niscorp/vex';
import type { ScopeBehaviors, ScopePolicy } from '@niscorp/vex';

const PHASES = ['read', 'update', 'delete'] as const;
type Phase = (typeof PHASES)[number];

export type RowRules = {
  open: readonly { table: string; roles: readonly string[] }[];
  clashes: readonly { table: string; phase: Phase; roles: readonly [string, string] }[];
};

export type RowRulesConfig = {
  charter: Charter;
  wearable: readonly (readonly string[])[];
  grants: readonly string[];
  behaviors: ScopeBehaviors;
  viewNames: ReadonlySet<string>;
};

const policyOf = ({ charter, grants, behaviors }: RowRulesConfig, role: string): ScopePolicy | undefined => {
  try {
    return createScopePolicy(resolvePrincipal(charter, grants, [role], 'data'), behaviors, resolveScoping(charter, role));
  } catch {
    // An unknown or cyclic role is the charter verifier's finding.
    return undefined;
  }
};

const matchesOf = (policy: ScopePolicy, table: string, phase: Phase): readonly string[] | undefined => {
  const rule = policy.entities[table];
  if (rule === undefined || 'public' in rule || 'deny' in rule) return undefined;
  return rule[phase]?.flatMap((each) => ('match' in each ? [`${each.match} ${'in' in each ? `in ${each.in}` : `= ${each.to}`}`] : []));
};

// Every rule narrows: whoever has all the rules of the other reaches no row the other does not.
const isWithin = (narrow: readonly string[], wide: readonly string[]): boolean => wide.every((rule) => narrow.includes(rule));

const pairsOf = (roles: readonly string[]): (readonly [string, string])[] => roles.flatMap((one, at) => roles.slice(at + 1).map((other): readonly [string, string] => [one, other]));

const clashesOn = (table: string, phase: Phase, policies: ReadonlyMap<string, ScopePolicy>, wearable: readonly (readonly string[])[]): RowRules['clashes'] => {
  const held = new Map(
    [...policies].flatMap(([role, policy]): [string, readonly string[]][] => {
      const rules = matchesOf(policy, table, phase);
      return rules === undefined ? [] : [[role, rules]];
    }),
  );
  const rulesOf = (role: string): readonly string[] => held.get(role) ?? [];
  const pairs = pairsOf([...held.keys()].sort()).filter(([one, other]) => !isWithin(rulesOf(one), rulesOf(other)) && !isWithin(rulesOf(other), rulesOf(one)));
  if (pairs.length === 0) return [];
  const worn = wearable.map((roles) => roles.filter((role) => held.has(role)));
  // A third role that reaches all either does leaves nothing of theirs out.
  const isOpenAmong = (roles: readonly string[], [one, other]: readonly [string, string]): boolean =>
    roles.includes(one) && roles.includes(other) && !roles.some((role) => isWithin(rulesOf(one), rulesOf(role)) && isWithin(rulesOf(other), rulesOf(role)));
  return pairs.filter((pair) => worn.some((roles) => isOpenAmong(roles, pair))).map((roles) => ({ table, phase, roles }));
};

export const rowRulesOf = (config: RowRulesConfig): RowRules => {
  const { behaviors, charter, viewNames, wearable } = config;
  const counted = wearable.length === 0 ? Object.keys(charter) : [...new Set([...wearable.flat(), 'public'])];
  const policies = new Map(
    counted.sort().flatMap((role): [string, ScopePolicy][] => {
      const policy = policyOf(config, role);
      return policy === undefined ? [] : [[role, policy]];
    }),
  );
  const tables = [...new Set([...policies.values()].flatMap((policy) => Object.keys(policy.entities)))].filter((table) => !viewNames.has(table)).sort();
  const reaching = (table: string): string[] => [...policies].flatMap(([role, policy]) => (PHASES.some((phase) => matchesOf(policy, table, phase) !== undefined) ? [role] : []));
  return {
    open: tables.filter((table) => !Object.hasOwn(behaviors, table)).flatMap((table) => {
      const roles = reaching(table);
      return roles.length === 0 ? [] : [{ table, roles }];
    }),
    clashes: tables.filter((table) => Object.hasOwn(behaviors, table)).flatMap((table) => PHASES.flatMap((phase) => clashesOn(table, phase, policies, wearable))),
  };
};

export const sayRowRules = ({ open, clashes }: RowRules): string[] => [
  ...(open.length === 0
    ? []
    : [
        `the behaviors do not name ${open.length === 1 ? 'a table' : `${open.length} tables`} people hold, so they reach every row: ` +
          `${open.map(({ table, roles }) => `${table} (${roles.join(', ')})`).join('; ')}. ` +
          'Where that is meant, say it: `<table>: { default: {} }` (an empty `{}` alone closes the table). Where it is not, give it a rule, or deny it to the role.',
      ]),
  ...(clashes.length === 0
    ? []
    : [
        'two roles one person can hold have different row rules, and whoever holds both is under those of one: ' +
          `${clashes.map(({ table, phase, roles }) => `${table}.${phase} (${roles.join(' + ')})`).join('; ')}. ` +
          'Where a role has a `scoping`, an entry whose `reach` is that name asks for the rows of that role.',
      ]),
];
