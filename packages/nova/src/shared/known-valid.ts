import { isFrozenThrough } from './frozen';

// A frozen document cannot change after it was found valid, so it is read by its schema once and not once for every
// shell. One that is not frozen all the way down is read every time.
export type KnownValid = { has: (document: unknown) => boolean; add: (document: unknown) => void };

export const createKnownValid = (): KnownValid => {
  const known = new WeakSet<object>();
  return {
    has: (document) => typeof document === 'object' && document !== null && known.has(document),
    add: (document) => {
      if (typeof document === 'object' && document !== null && isFrozenThrough(document)) known.add(document);
    },
  };
};
