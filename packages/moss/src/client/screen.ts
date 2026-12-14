import type { RenderNode } from '@niscorp/nova';
import { ServerMessageSchema, applyDelta, frameHash } from '../protocol';
import type { DeltaOp, DocumentSnapshot } from '../protocol';

export type WireSnapshot = {
  frame: RenderNode[];
  trees: ReadonlyMap<string, RenderNode[]>;
};

const EMPTY: WireSnapshot = { frame: [], trees: new Map() };

const rebuiltFrame = (base: string, ops: readonly DeltaOp[], hash: number): { text: string; tree: RenderNode[] } | undefined => {
  try {
    const text = applyDelta(base, ops);
    if (frameHash(text) !== hash) return undefined;
    const frame = ServerMessageSchema.safeParse(JSON.parse(text));
    return frame.success && frame.data.type === 'render' ? { text, tree: frame.data.tree } : undefined;
  } catch {
    return undefined;
  }
};

const isSame = (a: RenderNode[] | undefined, b: RenderNode[]): boolean => JSON.stringify(a) === JSON.stringify(b);

export type Screen = {
  snapshot: () => WireSnapshot;
  frame: (tree: RenderNode[], text: string) => void;
  render: (canvas: string, tree: RenderNode[], text: string) => void;
  renderDelta: (canvas: string, ops: readonly DeltaOp[], hash: number) => boolean;
  blank: () => void;
  forgetBases: () => void;
};

export const createScreen = (config: {
  initial: DocumentSnapshot | undefined;
  delta: boolean;
  changed: () => void;
}): Screen => {
  // Of a page the server drew there is no text as it arrived: what comes first is compared with its trees.
  let drawn = config.initial;
  let snapshot: WireSnapshot = drawn === undefined ? EMPTY : { frame: drawn.frame, trees: new Map(Object.entries(drawn.trees)) };
  // Each canvas's last render message, byte for byte as it arrived: what the next delta is written against.
  const bases = new Map<string, string>();
  // What is on screen, as the text it arrived as. Unlike the bases it outlives a reconnect: a
  // reconnect, or a page coming back, is sent every screen again, and the same one draws nothing.
  const shown = new Map<string, string>();
  let shownFrame: string | undefined;
  const show = (next: WireSnapshot): void => {
    snapshot = next;
    config.changed();
  };
  const showTree = (canvas: string, tree: RenderNode[], text: string): void => {
    const before = shown.get(canvas);
    if (before === text) return;
    shown.set(canvas, text);
    if (before === undefined && isSame(drawn?.trees[canvas], tree)) return;
    show({ ...snapshot, trees: new Map(snapshot.trees).set(canvas, tree) });
  };
  return {
    snapshot: () => snapshot,
    frame: (tree, text) => {
      const before = shownFrame;
      if (before === text) return;
      shownFrame = text;
      if (before === undefined && isSame(drawn?.frame, tree)) return;
      show({ ...snapshot, frame: tree });
    },
    render: (canvas, tree, text) => {
      if (config.delta) bases.set(canvas, text);
      showTree(canvas, tree, text);
    },
    renderDelta: (canvas, ops, hash) => {
      const base = bases.get(canvas);
      const rebuilt = base === undefined ? undefined : rebuiltFrame(base, ops, hash);
      if (rebuilt === undefined) {
        bases.delete(canvas);
        return false;
      }
      bases.set(canvas, rebuilt.text);
      showTree(canvas, rebuilt.tree, rebuilt.text);
      return true;
    },
    blank: () => {
      shown.clear();
      shownFrame = undefined;
      drawn = undefined;
      show(EMPTY);
    },
    forgetBases: () => bases.clear(),
  };
};
