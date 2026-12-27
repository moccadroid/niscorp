import { createScopePolicy, handleQuery, mergeScopePolicies } from '@niscorp/vex';
import type { ExecuteRecord, MutationClient, QueryEngine, QueryResult, ScopePolicy } from '@niscorp/vex';
import { resolvePrincipal, resolveScoping } from '@niscorp/charter';
import { z } from 'zod';
import type { ResolvedIdentity } from '../identity';
import type { NiscApp } from '../manifest';

type PolicySource = Pick<NiscApp, 'charter' | 'behaviors'>;

export const resolvePolicyForRoles = (app: PolicySource, grants: readonly string[], roles: readonly string[]): ScopePolicy => {
  const behaviors = app.behaviors ?? {};
  // One policy per role, then merged: each role's rows are scoped by that
  // role's own reach, and the union is what somebody wearing several may do.
  return mergeScopePolicies(
    roles.map((role) =>
      createScopePolicy(resolvePrincipal(app.charter, grants, [role], 'data'), behaviors, resolveScoping(app.charter, role)),
    ),
  );
};

export const resolvePolicyAtReachForRoles = (
  app: PolicySource,
  grants: readonly string[],
  roles: readonly string[],
  reach: string,
): ScopePolicy => createScopePolicy(resolvePrincipal(app.charter, grants, roles, 'data'), app.behaviors ?? {}, reach);

export type Policies = {
  of: (who: Pick<ResolvedIdentity, 'roles'>) => ScopePolicy;
  atReach: (who: Pick<ResolvedIdentity, 'memoKey' | 'roles'>, reach: string) => ScopePolicy;
  drop: () => void;
};

export const createPolicies = (config: {
  charter: NiscApp['charter'];
  behaviors?: NiscApp['behaviors'];
  grants: readonly string[];
}): Policies => {
  const { grants } = config;
  const governed: PolicySource = { charter: config.charter, behaviors: config.behaviors };

  const policies = new Map<string, ScopePolicy>();
  const reachPolicies = new Map<string, ScopePolicy>();

  return {
    of: (who) => {
      // Not by `memoKey`, which sorts the roles: on a tie the merge keeps the rules of the role listed first.
      const key = who.roles.join('\0');
      const hit = policies.get(key);
      if (hit !== undefined) return hit;
      const compiled = resolvePolicyForRoles(governed, grants, who.roles);
      policies.set(key, compiled);
      return compiled;
    },
    atReach: (who, reach) => {
      const key = `${who.memoKey}\u0000${reach}`;
      const hit = reachPolicies.get(key);
      if (hit !== undefined) return hit;
      const compiled = resolvePolicyAtReachForRoles(governed, grants, who.roles, reach);
      reachPolicies.set(key, compiled);
      return compiled;
    },
    drop: () => {
      policies.clear();
      reachPolicies.clear();
    },
  };
};

export type ExecuteAs = (role: string, fingerprint: string, context: Record<string, unknown>, scope?: Record<string, unknown>) => Promise<unknown>;

export type ExecuteAsDeps = {
  engine: QueryEngine;
  db: MutationClient;
  policyFor: (roles: readonly string[]) => ScopePolicy;
  policyAtReach: (roles: readonly string[], reach: string) => ScopePolicy;
  onExecute?: (record: ExecuteRecord) => void;
  checkMovedRows?: boolean;
};

const replayAs = async (
  deps: ExecuteAsDeps,
  role: string,
  fingerprint: string,
  context: Record<string, unknown>,
  scope: Record<string, unknown>,
): Promise<QueryResult> => {
  const roles = [role];
  const policy = deps.policyFor(roles);
  const outcome = await handleQuery(
    {
      engine: deps.engine,
      locked: true,
      scopePolicy: policy,
      policyForReach: (reach) => deps.policyAtReach(roles, reach),
      mutations: { client: deps.db, policy, ...(deps.checkMovedRows === false ? { checkMovedRows: false } : {}) },
      ...(deps.onExecute !== undefined ? { onExecute: deps.onExecute } : {}),
    },
    { fingerprint, context },
    scope,
  );
  if (outcome.status !== 200) console.error(`[moss:executeAs] "${fingerprint}" as "${role}" refused (${outcome.status})`, outcome.body);
  return outcome;
};

const resultOf = (body: unknown): unknown => (body !== null && typeof body === 'object' && 'result' in body ? body.result : undefined);

export const createExecuteAs =
  (deps: ExecuteAsDeps): ExecuteAs =>
  async (role, fingerprint, context, scope = {}) => {
    const outcome = await replayAs(deps, role, fingerprint, context, scope);
    return outcome.status === 200 ? resultOf(outcome.body) : undefined;
  };

export class ExecuteAsError extends Error {
  readonly fingerprint: string;
  readonly status: number;
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>> | undefined;
  readonly vexMessage: string;

  constructor(failure: { fingerprint: string; status: number; code: string; details?: Readonly<Record<string, unknown>> | undefined; vexMessage: string }) {
    // Nova puts a thrown error's message on the screen.
    super('This could not be completed.');
    this.name = 'ExecuteAsError';
    this.fingerprint = failure.fingerprint;
    this.status = failure.status;
    this.code = failure.code;
    this.details = failure.details;
    this.vexMessage = failure.vexMessage;
  }
}

const FailureSchema = z.object({ error: z.string(), message: z.string(), details: z.record(z.string(), z.unknown()).optional() });

export const createExecuteAsOrThrow =
  (deps: ExecuteAsDeps): ExecuteAs =>
  async (role, fingerprint, context, scope = {}) => {
    const outcome = await replayAs(deps, role, fingerprint, context, scope);
    if (outcome.status === 200) return resultOf(outcome.body);
    const { error: code, message: vexMessage, details } = FailureSchema.parse(outcome.body);
    throw new ExecuteAsError({ fingerprint, status: outcome.status, code, details, vexMessage });
  };
