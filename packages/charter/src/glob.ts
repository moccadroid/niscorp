// Not a regular expression: one made from a pattern with many stars backtracks for as long as the id allows.
const matcherOf = (pattern: string): ((id: string) => boolean) => {
  const parts = pattern.split('*');
  const first = parts[0] ?? '';
  if (parts.length === 1) return (id) => id === first;
  const last = parts[parts.length - 1] ?? '';
  const between = parts.slice(1, -1);
  return (id) => {
    if (id.length < first.length + last.length || !id.startsWith(first) || !id.endsWith(last)) return false;
    const end = id.length - last.length;
    let at = first.length;
    for (const part of between) {
      const found = id.indexOf(part, at);
      if (found < 0 || found + part.length > end) return false;
      at = found + part.length;
    }
    return true;
  };
};

export const matchGlob = (pattern: string, id: string): boolean => matcherOf(pattern)(id);

export const matchAll = (patterns: readonly string[], ids: readonly string[]): Set<string> => {
  const out = new Set<string>();
  for (const pattern of patterns) {
    const matches = matcherOf(pattern);
    for (const id of ids) if (matches(id)) out.add(id);
  }
  return out;
};
