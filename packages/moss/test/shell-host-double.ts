import type { ActionDefinition, FetchFn, LayoutNode } from '@niscorp/nova';
import { componentsNamedIn, shellComponents, shellWithStoredLayouts } from '../src/artifactory/artifacts';
import { actionsWithStoredLayouts, definitionsFor } from '../src/artifactory/roles';
import type { NiscApp, ShellManifest } from '../src/manifest';
import { createShellHost } from '../src/shells';
import type { ShellHost, ShellHostConfig } from '../src/shells';
import type { ShellComposition } from '../src/shells/types';
import type { OwnedShellHost } from '../src/shells/types';

export type HostSetup = {
  app: NiscApp;
  manifest?: ShellManifest;
  actions?: () => Readonly<Record<string, ActionDefinition>>;
  resolve: (principal: string | null) => Promise<{
    roles: readonly string[];
    scope: Record<string, unknown>;
    catalog: { ids: readonly string[]; hash?: string };
    variants: ReadonlyMap<string, LayoutNode>;
  }>;
  wire: (token: string | null) => FetchFn;
  idleMs?: number;
  delta?: boolean;
  endpointTimeoutMs?: number;
  entries?: ShellComposition['entries'];
} & Pick<ShellHostConfig, 'kept' | 'wrapWire' | 'answerIntent' | 'revokeSessions' | 'telemetry'>;

export const hostConfig = (setup: HostSetup): ShellHostConfig => {
  const { app } = setup;
  const shell = setup.manifest ?? app.shell;
  if (shell === undefined) throw new Error('hostConfig: the app has no `shell`, and no manifest was named.');
  const actions = setup.actions ?? ((): Readonly<Record<string, ActionDefinition>> => app.actions);
  return {
    composition: async (principal) => {
      const who = await setup.resolve(principal);
      const stored = actionsWithStoredLayouts(definitionsFor(actions(), who.catalog.ids, who.variants));
      const { layouts: ofShell, ...named } = shellWithStoredLayouts(shell);
      return {
        roles: who.roles,
        scope: who.scope,
        actions: stored.actions,
        components: shellComponents(componentsNamedIn({ actions: actions(), layouts: app.layouts }), shell),
        ...named,
        // Its catalog is handed over, not read off the charter: so are the functions it may call, all of them.
        grantedFunctions: (names) => new Set(names),
        layoutStore: { ...shell.layoutStore, ...ofShell, ...stored.layouts },
        ...(shell.fragments !== undefined ? { fragments: shell.fragments } : {}),
        ...(setup.entries !== undefined ? { entries: setup.entries } : {}),
      };
    },
    hooks: {
      ...(shell.inputs !== undefined ? { inputs: shell.inputs } : {}),
      ...(shell.seeds !== undefined ? { seeds: shell.seeds } : {}),
      ...(app.phrases !== undefined ? { phrases: app.phrases } : {}),
      ...(app.functions !== undefined ? { functions: app.functions } : {}),
      ...(app.onSession !== undefined ? { onSession: app.onSession } : {}),
      ...(app.runs !== undefined ? { runs: app.runs } : {}),
      ...(app.reconcilers !== undefined ? { reconcilers: app.reconcilers } : {}),
    },
    ...(app.phraseKeys !== undefined ? { phraseKeys: app.phraseKeys } : {}),
    ...(setup.kept !== undefined ? { kept: setup.kept } : {}),
    wire: setup.wire,
    ...(setup.wrapWire !== undefined ? { wrapWire: setup.wrapWire } : {}),
    ...(setup.answerIntent !== undefined ? { answerIntent: setup.answerIntent } : {}),
    ...(setup.revokeSessions !== undefined ? { revokeSessions: setup.revokeSessions } : {}),
    ...(setup.telemetry !== undefined ? { telemetry: setup.telemetry } : {}),
    limits: {
      ...(setup.idleMs !== undefined ? { idleMs: setup.idleMs } : {}),
      ...(setup.delta !== undefined ? { delta: setup.delta } : {}),
      ...(setup.endpointTimeoutMs !== undefined ? { endpointTimeoutMs: setup.endpointTimeoutMs } : {}),
    },
  };
};

export const standHost = (config: ShellHostConfig): ShellHost & Pick<OwnedShellHost, 'adopt' | 'stop'> => {
  const { host, adopt, stop } = createShellHost(config);
  return { ...host, adopt, stop };
};
