import type { ActionInstance } from '../action';
import type { RenderNode } from '../layout';
import type { Shell } from './types';
import { ACTION_SLOT_NAME, CANVAS_SLOT_NAME } from './slot-names';

// What stands in the slots of a tree. `canvas` answers a canvas's tree flattened already.
export type SlotTrees = {
  canvas: (canvasId: string) => RenderNode[];
  action: (instanceId: string) => { instance: ActionInstance; tree: RenderNode[] } | undefined;
};

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

const emptyFragment = (): RenderNode => ({ type: 'fragment', children: [] });

export const flattenWith = (tree: RenderNode[], slots: SlotTrees): RenderNode[] =>
  tree.map((node) => flattenNode(node, slots));

const flattenNode = (node: RenderNode, slots: SlotTrees): RenderNode => {
  if (node.type !== 'component') {
    if (node.type === 'fragment') {
      return { type: 'fragment', children: flattenWith(node.children, slots) };
    }
    return node;
  }

  if (node.name === CANVAS_SLOT_NAME) {
    const canvasId = asString(node.props['canvasId']);
    if (canvasId === undefined) return emptyFragment();
    return { type: 'fragment', children: slots.canvas(canvasId) };
  }

  if (node.name === ACTION_SLOT_NAME) {
    const instanceId = asString(node.props['instanceId']);
    const shown = instanceId === undefined ? undefined : slots.action(instanceId);
    if (instanceId === undefined || shown === undefined) return emptyFragment();
    const { canvasId, definitionId } = shown.instance;
    return { type: 'component', name: ACTION_SLOT_NAME, props: { instanceId, canvasId, definitionId }, children: shown.tree, key: instanceId };
  }

  return { ...node, children: flattenWith(node.children, slots) };
};

export const flattenRenderTree = (tree: RenderNode[], shell: Shell): RenderNode[] =>
  flattenWith(tree, {
    canvas: (canvasId) => flattenRenderTree(shell.getCanvasRenderTree(canvasId), shell),
    action: (instanceId) => {
      const runtime = shell.getRuntime(instanceId);
      return runtime === undefined ? undefined : { instance: runtime.instance, tree: runtime.render() };
    },
  });
