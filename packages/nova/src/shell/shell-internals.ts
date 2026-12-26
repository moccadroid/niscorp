import type {
  ActionDefinition,
  ActionFragment,
  ActionRuntime,
  EndpointHandler,
  FunctionHandler,
  LanguageOptions,
  NavigationEffect,
  OnErrorHandler,
} from '../action';
import { ActionDefinitionSchema, ActionFragmentSchema } from '../action';
import { createActionRuntime } from '../action/runtime/runtime';
import { depthRefusal, exceedsDepth } from '@niscorp/strata';
import type { RuntimeRegistry } from './runtime-registry';
import type { Shell } from './types';
import type { ComponentRegistry, LayoutStore } from '../layout';
import type { EventBus } from '../shared/event-bus';
import type { MessageBus } from '../shared/message-bus';
import {
  DefinitionValidationError,
  type DefinitionValidationFailure,
} from '../shared/errors';
import type { FailedValueReporter } from '../shared/failed-value';
import { createKnownValid } from '../shared/known-valid';
import type { IdFactory } from '../shared/ids';
import type { FetchFn, TransformFn } from '../action';
import type { Canvas } from './canvas';
import type { CanvasState } from './types';

const validActions = createKnownValid();
const validFragments = createKnownValid();

export const validateActions = (actions: Record<string, ActionDefinition>): void => {
  const failures: DefinitionValidationFailure[] = [];
  for (const [actionId, def] of Object.entries(actions)) {
    if (validActions.has(def)) continue;
    // Asked before the schema reads it: a recursive schema overflows the
    // stack on a deep enough document instead of refusing it.
    if (exceedsDepth(def)) {
      failures.push({ id: actionId, issues: [{ code: 'custom', path: [], message: depthRefusal(), input: undefined }] });
      continue;
    }
    const result = ActionDefinitionSchema.safeParse(def);
    if (result.success) validActions.add(def);
    else failures.push({ id: actionId, issues: result.error.issues });
  }
  if (failures.length > 0) {
    throw new DefinitionValidationError(
      `${failures.length} action definition(s) failed validation`,
      { failures },
    );
  }
};

export const validateFragments = (fragments: Record<string, ActionFragment>): void => {
  const failures: DefinitionValidationFailure[] = [];
  for (const [fragmentId, frag] of Object.entries(fragments)) {
    if (validFragments.has(frag)) continue;
    if (exceedsDepth(frag)) {
      failures.push({ id: fragmentId, issues: [{ code: 'custom', path: [], message: depthRefusal(), input: undefined }] });
      continue;
    }
    const result = ActionFragmentSchema.safeParse(frag);
    if (result.success) validFragments.add(frag);
    else failures.push({ id: fragmentId, issues: result.error.issues });
  }
  if (failures.length > 0) {
    throw new DefinitionValidationError(
      `${failures.length} action fragment(s) failed validation`,
      { failures },
    );
  }
};

// A shell keeps both in one registry, so an id names an action or a fragment and never both.
export const refuseSharedId = (id: string): never => {
  throw new DefinitionValidationError(`"${id}" is the id of an action and of a fragment`, {
    failures: [{ id, issues: [{ code: 'custom', path: [], message: 'an id names an action or a fragment, never both', input: undefined }] }],
  });
};

// Reported, not refused: the shell loads such a map under its keys.
export const misfiledDefinitions = (definitions: Record<string, ActionDefinition | ActionFragment>): DefinitionValidationError | undefined => {
  const failures: DefinitionValidationFailure[] = Object.entries(definitions)
    .filter(([key, def]) => def.id !== key)
    .map(([key, def]) => ({
      id: key,
      issues: [{ code: 'custom', path: ['id'], message: `keyed "${key}" but its id is "${def.id}": key the map by the id`, input: def.id }],
    }));
  if (failures.length === 0) return undefined;
  return new DefinitionValidationError(`${failures.length} definition(s) keyed by something other than their id`, { failures });
};

// Reported, not refused: the schema accepts such an endpoint, and fetch refuses its every call.
export const getEndpointsWithBody = (definitions: Record<string, ActionDefinition | ActionFragment>): DefinitionValidationError | undefined => {
  const failures: DefinitionValidationFailure[] = Object.entries(definitions).flatMap(([key, def]) => {
    const issues = Object.entries(def.endpoints ?? {})
      .filter(([, endpoint]) => 'method' in endpoint && endpoint.method === 'GET' && endpoint.request !== undefined)
      .map(([name]) => ({ code: 'custom' as const, path: ['endpoints', name, 'request'], message: `endpoint "${name}" is a GET with a request body: fetch sends no body with a GET, so every call fails`, input: undefined }));
    return issues.length === 0 ? [] : [{ id: key, issues }];
  });
  if (failures.length === 0) return undefined;
  return new DefinitionValidationError(`${failures.length} definition(s) with a GET endpoint that has a request body`, { failures });
};

export const snapshotCanvas = (canvas: Canvas): CanvasState => {
  const stack = canvas.stack.slice();
  return {
    id: canvas.id,
    stack,
    active: stack.length === 0 ? undefined : stack[stack.length - 1],
  };
};

export type RuntimeFactoryDeps = {
  eventBus: EventBus;
  messageBus: MessageBus;
  layoutStore: LayoutStore;
  registry: ComponentRegistry;
  transform?: TransformFn;
  fetch?: FetchFn;
  functions?: Record<string, FunctionHandler>;
  endpointTimeoutMs?: number;
  strict: boolean;
  onError?: OnErrorHandler;
  onFailedValue?: FailedValueReporter;
  instanceIdFn: IdFactory;
  onNavigate: (canvasId: string, effect: NavigationEffect) => void;
  onEndpoint?: EndpointHandler;
  onChain?: (chain: Promise<unknown>) => void;
  i18n?: () => LanguageOptions | undefined;
};

export const createRuntimeFactory = (deps: RuntimeFactoryDeps) => (
  canvasId: string,
  definition: ActionDefinition,
  input: Record<string, unknown> | undefined,
): ActionRuntime =>
  createActionRuntime({
    definition,
    canvasId,
    ...(input === undefined ? {} : { input }),
    eventBus: deps.eventBus,
    messageBus: deps.messageBus,
    layoutStore: deps.layoutStore,
    registry: deps.registry,
    ...(deps.transform === undefined ? {} : { transform: deps.transform }),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(deps.functions === undefined ? {} : { functions: deps.functions }),
    ...(deps.endpointTimeoutMs === undefined ? {} : { endpointTimeoutMs: deps.endpointTimeoutMs }),
    onNavigate: (effect) => deps.onNavigate(canvasId, effect),
    ...(deps.onEndpoint === undefined ? {} : { onEndpoint: deps.onEndpoint }),
    ...(deps.onChain === undefined ? {} : { onChain: deps.onChain }),
    strict: deps.strict,
    ...(deps.onError === undefined ? {} : { onError: deps.onError }),
    ...(deps.onFailedValue === undefined ? {} : { onFailedValue: deps.onFailedValue }),
    ...(deps.i18n === undefined ? {} : { i18n: deps.i18n }),
    instanceIdFn: deps.instanceIdFn,
  });

const shellRegistries = new WeakMap<Shell, RuntimeRegistry>();

export const rememberShellRegistry = (shell: Shell, registry: RuntimeRegistry): void => {
  shellRegistries.set(shell, registry);
};

export const getInternalRuntime = (
  shell: Shell,
  instanceId: string,
): ActionRuntime | undefined => {
  const registry = shellRegistries.get(shell);
  if (registry === undefined) return undefined;
  return registry.get(instanceId);
};
