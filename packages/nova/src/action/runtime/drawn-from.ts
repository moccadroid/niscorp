import type { ComponentRegistry, LayoutStore } from '@layout/types';
import { isFrozenThrough } from '@shared/frozen';
import { revisionOf } from '@shared/revision';
import type { ActionDefinition } from '../schemas';
import type { LanguageOptions } from '../types';

type DrawnFrom = {
  definition: ActionDefinition;
  data: Record<string, unknown>;
  dataRevision: number;
  layoutStore: LayoutStore;
  registry: ComponentRegistry;
  language: LanguageOptions | undefined;
};

export const isSameList = (a: readonly unknown[], b: readonly unknown[]): boolean => a.length === b.length && a.every((value, index) => value === b[index]);

// Above this many characters drawing anew is the cheaper of the two, as a card seldom shows all it has.
const MOST_DIGESTED = 64 * 1024;

// FNV-1a over the text, and its length: the text itself is as long as the data, for each instance of every shell.
const digestOf = (value: unknown): string | undefined => {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return undefined;
  }
  if (text === undefined || text.length > MOST_DIGESTED) return undefined;
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return `${text.length}:${hash >>> 0}`;
};

// Everything a tree is drawn from, so that two equal lists are one tree. The data goes in as a digest: whoever handed over
// a list in it has it still, and can add to it in place. Undefined: something in it can change and nothing would tell.
export const drawnFrom = ({ definition, data, dataRevision, layoutStore, registry, language }: DrawnFrom): readonly unknown[] | undefined => {
  const layouts = revisionOf(layoutStore);
  const components = revisionOf(registry);
  const phrases = language?.phrases;
  if (layouts === undefined || components === undefined || language?.onPhraseMiss !== undefined || !isFrozenThrough(phrases)) return undefined;
  const digest = digestOf(data);
  const layout = isFrozenThrough(definition.layout) ? definition.layout : digestOf(definition.layout);
  if (digest === undefined || (layout === undefined && definition.layout !== undefined)) return undefined;
  return [digest, dataRevision, layout, layouts, components, phrases, language?.phraseKeys];
};
