import { CLOSE_INVALID_TOKEN } from '../protocol';
import type { ServerMessage } from '../protocol';
import type { Connection, SocketConfig } from './socket';

export const DEFAULT_REVALIDATE_MS = 60 * 1000;

// Node keeps a timer's delay in 31 bits and cuts a longer one to 1 ms: an
// interval above this is no revalidation, as `0` is.
const MAX_INTERVAL_MS = 2 ** 31 - 1;

export type Credential = { token: string; principal: string } | null;

export type Revalidation = {
  track: (connection: Connection, credential: Credential) => void;
  release: (connection: Connection) => void;
  askAbout: (principal: string) => Promise<void>;
  stop: () => void;
};

export const createRevalidation = (config: Pick<SocketConfig, 'session' | 'revalidateMs' | 'remembered' | 'sessionLastsMs'>): Revalidation => {
  const live = new Map<Connection, Credential>();
  const revalidateMs = config.revalidateMs ?? DEFAULT_REVALIDATE_MS;
  // A token's checks, one at a time: a check asked for while one runs runs after it, so a sign-out
  // that lands during an earlier check is still asked about.
  type TokenCheck = { timer?: ReturnType<typeof setTimeout>; running: boolean; then?: 'ask' | 'read' };
  const checks = new Map<string, TokenCheck>();
  let stopped = false;

  const forget = (connection: Connection): void => {
    const credential = live.get(connection);
    live.delete(connection);
    if (credential === null || credential === undefined) return;
    config.remembered?.release(credential.token, connection);
    if (![...live.values()].some((held) => held?.token === credential.token)) {
      clearTimeout(checks.get(credential.token)?.timer);
      checks.delete(credential.token);
    }
  };

  const expire = (connection: Connection): void => {
    forget(connection);
    const told = (): void => connection.send(JSON.stringify({ type: 'error', code: 'invalid_token', message: 'The session token no longer resolves to this principal.' } satisfies ServerMessage));
    const closed = (): void => connection.close(CLOSE_INVALID_TOKEN, 'session expired');
    for (const step of [told, closed]) {
      try {
        step();
      } catch (error) {
        console.error('[moss/socket] a connection whose session expired could not be told so or closed, and is let go:', error);
      }
    }
  };

  // A connection whose question is still out is not asked again: a verifier that never answers is asked once for each.
  const asking = new Set<Connection>();

  type Presenting = { connection: Connection; principal: string };

  const question = async (token: string, presenting: readonly Presenting[]): Promise<void> => {
    for (const { connection } of presenting) asking.add(connection);
    try {
      const resolved = await config.session(token);
      config.remembered?.settle(token, resolved);
      for (const { connection, principal } of presenting) if (resolved !== principal && live.has(connection)) expire(connection);
    } finally {
      for (const { connection } of presenting) asking.delete(connection);
    }
  };

  const holdersOf = (token: string): Presenting[] =>
    [...live].flatMap(([connection, credential]) => (credential?.token === token ? [{ connection, principal: credential.principal }] : []));

  const later = (token: string, entry: TokenCheck, inMs: number): void => {
    entry.timer = setTimeout(() => void check(token, 'ask'), Math.min(Math.max(inMs, 0), MAX_INTERVAL_MS));
    entry.timer.unref?.();
  };

  // `ask` puts the token to the verifier, then reads when its session ends and waits for that; `read` only
  // reads the end. A check that fails is made again a minute later: an unreachable store is not
  // evidence that a session ended, nor that it goes on.
  const check = async (token: string, how: 'ask' | 'read'): Promise<void> => {
    const lastsMs = config.sessionLastsMs;
    if (lastsMs === undefined || stopped) return;
    const entry = checks.get(token) ?? { running: false };
    checks.set(token, entry);
    if (entry.running) {
      entry.then = how === 'ask' || entry.then === 'ask' ? 'ask' : 'read';
      return;
    }
    entry.running = true;
    clearTimeout(entry.timer);
    try {
      if (holdersOf(token).length === 0) return;
      if (how === 'ask') await question(token, holdersOf(token));
      if (stopped || holdersOf(token).length === 0) return;
      const remaining = await lastsMs(token);
      if (stopped) return;
      // No row: the verifier is asked, at once where it was not just asked.
      if (remaining === null) {
        if (how === 'ask') later(token, entry, DEFAULT_REVALIDATE_MS);
        else entry.then = 'ask';
        return;
      }
      later(token, entry, remaining);
    } catch (error) {
      console.error('[moss/socket] could not ask about a session, nor read when it ends. Its connections stay open, and are asked again in a minute:', error);
      if (!stopped) later(token, entry, DEFAULT_REVALIDATE_MS);
    } finally {
      entry.running = false;
      const then = entry.then;
      entry.then = undefined;
      if (checks.get(token) !== entry) clearTimeout(entry.timer);
      else if (holdersOf(token).length === 0) {
        clearTimeout(entry.timer);
        checks.delete(token);
      } else if (then !== undefined) void check(token, then);
    }
  };

  // A pass asks about every token at once, one question for each, and waits for the answers until the next pass is due.
  // One that comes later is acted on when it comes.
  const revalidate = async (): Promise<void> => {
    const byToken = new Map<string, Presenting[]>();
    let asked = 0;
    for (const [connection, credential] of live) {
      if (credential === null || asking.has(connection)) continue;
      asked += 1;
      byToken.set(credential.token, [...(byToken.get(credential.token) ?? []), { connection, principal: credential.principal }]);
    }
    let due: ReturnType<typeof setTimeout> | undefined;
    const passDue = new Promise<false>((resolve) => {
      due = setTimeout(() => resolve(false), revalidateMs);
      due.unref?.();
    });
    const unanswered: unknown[] = [];
    try {
      await Promise.all(
        [...byToken].map(async ([token, presenting]) => {
          const answer = question(token, presenting);
          try {
            if (!(await Promise.race([answer.then(() => true), passDue]))) {
              answer.catch((error: unknown) =>
                console.error('[moss/socket] the session verifier could not be asked about a token after its pass went on. Its connections stay open and are asked again:', error),
              );
            }
          } catch (error) {
            // An unreachable verifier is not evidence that a session ended: the
            // connection stays, and is asked about again next pass.
            unanswered.push(...presenting.map(() => error));
          }
        }),
      );
    } finally {
      clearTimeout(due);
    }
    if (unanswered.length > 0) {
      console.error(`[moss/socket] the session verifier could not be asked about ${unanswered.length} of ${asked} connection(s). They stay open and are asked again:`, unanswered[0]);
    }
  };

  let passing = false;
  let dueWhilePassing = false;
  const pass = async (): Promise<void> => {
    if (passing) {
      dueWhilePassing = true;
      return;
    }
    passing = true;
    try {
      await revalidate();
    } catch (error) {
      console.error('[moss/socket] a revalidation pass failed, and the next one starts over:', error);
    } finally {
      passing = false;
      if (dueWhilePassing && sweeper !== undefined) {
        dueWhilePassing = false;
        void pass();
      }
    }
  };

  let sweeper: ReturnType<typeof setInterval> | undefined;
  if (revalidateMs > 0 && revalidateMs <= MAX_INTERVAL_MS) {
    sweeper = setInterval(() => void pass(), revalidateMs);
    sweeper.unref?.();
  }

  return {
    track: (connection, credential) => {
      live.set(connection, credential);
      if (credential === null) return;
      if (!checks.has(credential.token)) void check(credential.token, 'read');
      // A token is taken as verified for as long as a connection holds it only
      // where that connection is asked about it again.
      if (sweeper !== undefined) config.remembered?.hold(credential.token, credential.principal, connection, revalidateMs);
    },
    release: forget,
    askAbout: async (principal) => {
      const tokens = new Set([...live.values()].flatMap((credential) => (credential?.principal === principal ? [credential.token] : [])));
      await Promise.all([...tokens].map((token) => check(token, 'ask')));
    },
    stop: () => {
      stopped = true;
      if (sweeper !== undefined) clearInterval(sweeper);
      sweeper = undefined;
      for (const entry of checks.values()) clearTimeout(entry.timer);
      checks.clear();
    },
  };
};
