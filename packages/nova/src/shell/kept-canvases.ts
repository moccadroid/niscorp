import type { ActionRuntime } from '../action';
import { isSameList } from '../action/runtime/drawn-from';
import type { RenderNode } from '../layout';
import { flattenWith } from './flatten-render-tree';
import type { Shell } from './types';

export type KeptCanvases = { treeOf: (canvasId: string) => RenderNode[]; forget: (canvasId: string) => void };

type Kept = { drawn: string; under: readonly unknown[]; tree: RenderNode[] };

// A canvas's own layout is drawn every time, and is small: what it places is what each instance drew, which the runtime
// keeps. Where both are what they were, so is the tree, the same object.
export const createKeptCanvases = (deps: { draw: (canvasId: string) => RenderNode[]; runtimeOf: (instanceId: string) => ActionRuntime | undefined }): KeptCanvases => {
  const canvases = new Map<string, Kept>();
  const treeOf = (canvasId: string): RenderNode[] => {
    const placed = deps.draw(canvasId);
    const under: unknown[] = [];
    const noted = (tree: RenderNode[]): RenderNode[] => {
      under.push(tree);
      return tree;
    };
    const tree = flattenWith(placed, {
      canvas: (inner) => noted(treeOf(inner)),
      action: (instanceId) => {
        const runtime = deps.runtimeOf(instanceId);
        return runtime === undefined ? undefined : { instance: runtime.instance, tree: noted(runtime.renderKept()) };
      },
    });
    const drawn = JSON.stringify(placed);
    const last = canvases.get(canvasId);
    if (last !== undefined && last.drawn === drawn && isSameList(last.under, under)) return last.tree;
    canvases.set(canvasId, { drawn, under, tree });
    return tree;
  };
  return { treeOf, forget: (canvasId) => void canvases.delete(canvasId) };
};

const ofShells = new WeakMap<Shell, KeptCanvases>();

export const rememberKeptCanvases = (shell: Shell, kept: KeptCanvases): void => {
  ofShells.set(shell, kept);
};

export const keptCanvasesOf = (shell: Shell): KeptCanvases | undefined => ofShells.get(shell);
