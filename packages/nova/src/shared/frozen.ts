const known = new WeakSet<object>();

// Frozen all the way down, a document cannot change any more.
export const isFrozenThrough = (document: unknown): boolean => {
  if (typeof document !== 'object' || document === null) return true;
  if (known.has(document)) return true;
  const pending: unknown[] = [document];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next !== 'object' || next === null) continue;
    if (!Object.isFrozen(next)) return false;
    // One at a time: spread, a long list overflows the stack.
    for (const inner of Object.values(next)) pending.push(inner);
  }
  known.add(document);
  return true;
};
