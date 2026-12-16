import type { SessionVerifier } from '../runtime';

export type RememberedSessions = {
  lookUp: SessionVerifier;
  hold: (token: string, principal: string, holder: object, askedEveryMs: number) => void;
  release: (token: string, holder: object) => void;
  settle: (token: string, principal: string | null) => void;
  forgetPrincipal: (principal: string) => void;
  size: () => number;
};

export type RememberedSessionsContext = {
  verify: SessionVerifier;
  forMs: number;
  max?: number;
  now?: () => number;
};

export const DEFAULT_REMEMBERED_MAX = 10_000;

type Entry = { principal: string; answeredAt: number; until: number; holders: Set<object>; heldMs: number };

// A token's answer, kept by this process for `forMs` after it was given. Held
// by a connection that is asked about it again every `askedEveryMs` (the
// socket's revalidation), it is kept that much longer after each answer: a
// store that stops answering does not keep it for ever. A refusal is never
// kept: the next ask goes back.
export const rememberSessions = (ctx: RememberedSessionsContext): RememberedSessions => {
  const max = ctx.max ?? DEFAULT_REMEMBERED_MAX;
  const now = ctx.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const tokensOf = new Map<string, Set<string>>();
  const pending = new Map<string, Promise<string | null>>();
  // A forget moves it: an ask that went out before it read the store before
  // the forget, and its answer is handed to whoever waits but not kept.
  let epoch = 0;
  let sweptAt = now();

  const forget = (token: string): void => {
    const entry = entries.get(token);
    if (entry === undefined) return;
    entries.delete(token);
    const tokens = tokensOf.get(entry.principal);
    tokens?.delete(token);
    if (tokens?.size === 0) tokensOf.delete(entry.principal);
  };

  const sweep = (at: number): void => {
    sweptAt = at;
    for (const [token, entry] of [...entries]) if (entry.holders.size === 0 && at >= entry.until) forget(token);
    for (const [token, entry] of [...entries]) {
      if (entries.size < max) return;
      if (entry.holders.size === 0) forget(token);
    }
  };

  const keep = (token: string, principal: string, at: number): void => {
    const held = entries.get(token);
    if (held !== undefined && held.principal === principal) {
      held.answeredAt = at;
      held.until = at + (held.holders.size > 0 ? held.heldMs : ctx.forMs);
      return;
    }
    forget(token);
    if (entries.size >= max || at - sweptAt >= ctx.forMs) sweep(at);
    entries.set(token, { principal, answeredAt: at, until: at + ctx.forMs, holders: new Set(), heldMs: 0 });
    tokensOf.set(principal, (tokensOf.get(principal) ?? new Set<string>()).add(token));
  };

  const lookUp = (token: string): Promise<string | null> => {
    const at = now();
    const entry = entries.get(token);
    if (entry !== undefined && at < entry.until) return Promise.resolve(entry.principal);
    const out = pending.get(token);
    if (out !== undefined) return out;
    const askedAt = epoch;
    const asked = Promise.resolve(token).then(ctx.verify);
    const work = asked
      .then((principal) => {
        if (principal !== null && askedAt === epoch) keep(token, principal, now());
        return principal;
      })
      .finally(() => {
        if (pending.get(token) === work) pending.delete(token);
      });
    pending.set(token, work);
    return work;
  };

  return {
    lookUp,
    hold: (token, principal, holder, askedEveryMs) => {
      const entry = entries.get(token);
      if (entry === undefined || entry.principal !== principal) return;
      entry.holders.add(holder);
      entry.heldMs = Math.max(entry.heldMs, askedEveryMs + ctx.forMs);
      // From the store's last answer, never from now: a connection that comes
      // while the store is down was let in on what was remembered.
      entry.until = Math.max(entry.until, entry.answeredAt + entry.heldMs);
    },
    release: (token, holder) => {
      const entry = entries.get(token);
      if (entry === undefined) return;
      entry.holders.delete(holder);
      // Let go by its last connection, it is kept only as long as an answer is.
      if (entry.holders.size === 0) entry.until = Math.min(entry.until, now() + ctx.forMs);
    },
    settle: (token, principal) => {
      const entry = entries.get(token);
      if (entry === undefined) return;
      if (principal === entry.principal) {
        entry.answeredAt = now();
        entry.until = entry.answeredAt + (entry.holders.size > 0 ? entry.heldMs : ctx.forMs);
        return;
      }
      epoch += 1;
      pending.clear();
      forget(token);
    },
    forgetPrincipal: (principal) => {
      epoch += 1;
      // Whoever asks from now on asks the store: an answer still out was read before.
      pending.clear();
      for (const token of [...(tokensOf.get(principal) ?? [])]) forget(token);
    },
    size: () => entries.size,
  };
};
