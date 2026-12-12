import { renderLayoutFromStore } from '@layout/renderer';
import type { LayoutNode } from '@layout/schemas';
import type {
  ComponentRegistry,
  DataStoreView,
  LayoutStore,
  RenderContext,
  RenderNode,
  RenderOnError,
} from '@layout/types';
import { isArray, isObject } from '@shared/common';
import type { ActionDefinition } from '../schemas';

export type RenderRuntimeContext = {
  store: LayoutStore;
  registry: ComponentRegistry;
  strict?: boolean;
  onError?: RenderOnError;
  phrases?: RenderContext['phrases'];
  phraseKeys?: RenderContext['phraseKeys'];
  onPhraseMiss?: RenderContext['onPhraseMiss'];
};

const isLayoutNode = (value: unknown): value is LayoutNode => {
  if (value === null) return true;
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return true;
  if (isArray(value)) return true;
  if (isObject(value)) return true;
  return false;
};

export const renderRuntime = (
  definition: ActionDefinition,
  dataStore: DataStoreView,
  ctx: RenderRuntimeContext,
): RenderNode[] => {
  const layout = definition.layout;
  if (layout === undefined) return [];
  const named: RenderContext = { ...ctx, actionId: definition.id };
  if (typeof layout === 'string') {
    const target = ctx.store.get(layout);
    if (target === undefined) return [];
    return renderLayoutFromStore(target, dataStore, named);
  }
  if (!isLayoutNode(layout)) return [];
  return renderLayoutFromStore(layout, dataStore, named);
};
