import { DefinitionValidationError } from '../shared/errors';
import { depthRefusal, exceedsDepth } from '@niscorp/strata';
import {
  isComponentNode,
  isConditionalNode,
  isLayoutRefNode,
  isLoopNode,
} from './guards';
import { isFrozenThrough } from '../shared/frozen';
import { createKnownValid } from '../shared/known-valid';
import { bumpRevision } from '../shared/revision';
import { LayoutNodeSchema, type LayoutNode } from './schemas';
import type { LayoutStore } from './types';

const validLayouts = createKnownValid();

export const createLayoutStore = (): LayoutStore => {
  const layouts = new Map<string, LayoutNode>();
  // Those that are not frozen: whoever has one can change it in place.
  const changeable = new Set<string>();

  const get = (id: string): LayoutNode | undefined => layouts.get(id);

  const refuseInvalid = (id: string, layout: LayoutNode): void => {
    if (validLayouts.has(layout)) return;
    // Before the schema: a deep enough layout overflows it.
    if (exceedsDepth(layout)) {
      throw new DefinitionValidationError(`Invalid layout for id "${id}"`, { failures: [{ id, issues: [{ code: 'custom', path: [], message: depthRefusal(), input: undefined }] }] });
    }
    const result = LayoutNodeSchema.safeParse(layout);
    if (!result.success) {
      throw new DefinitionValidationError(`Invalid layout for id "${id}"`, {
        failures: [{ id, issues: result.error.issues }],
      });
    }
    validLayouts.add(layout);
  };

  const set = (id: string, layout: LayoutNode): void => {
    refuseInvalid(id, layout);
    layouts.set(id, layout);
    if (isFrozenThrough(layout)) changeable.delete(id);
    else changeable.add(id);
    bumpRevision(store, changeable.size === 0);
  };

  const remove = (id: string): void => {
    layouts.delete(id);
    changeable.delete(id);
    bumpRevision(store, changeable.size === 0);
  };

  const list = (): string[] => Array.from(layouts.keys());

  const expand = (layout: LayoutNode, open: ReadonlySet<string>): LayoutNode => {
    const resolveReferences = (node: LayoutNode): LayoutNode => expand(node, open);
    if (isLayoutRefNode(layout)) {
      const target = layouts.get(layout.ref);
      // A ref met again inside its own expansion stays a ref: the renderer resolves it with data.
      if (target === undefined || open.has(layout.ref)) return layout;
      return expand(target, new Set([...open, layout.ref]));
    }
    if (Array.isArray(layout)) {
      return layout.map(resolveReferences);
    }
    if (isComponentNode(layout)) {
      const children = layout.children;
      let resolvedChildren: LayoutNode | LayoutNode[] | undefined;
      if (children === undefined) {
        resolvedChildren = undefined;
      } else if (Array.isArray(children)) {
        resolvedChildren = children.map(resolveReferences);
      } else {
        resolvedChildren = resolveReferences(children);
      }
      return {
        ...layout,
        ...(resolvedChildren === undefined ? {} : { children: resolvedChildren }),
      };
    }
    if (isConditionalNode(layout)) {
      return {
        ...layout,
        then: resolveReferences(layout.then),
        ...(layout.else === undefined ? {} : { else: resolveReferences(layout.else) }),
      };
    }
    if (isLoopNode(layout)) {
      return {
        ...layout,
        do: resolveReferences(layout.do),
      };
    }
    return layout;
  };

  const resolveReferences = (layout: LayoutNode): LayoutNode => expand(layout, new Set());

  const store: LayoutStore = { get, set, delete: remove, list, resolveReferences };
  bumpRevision(store);
  return store;
};
