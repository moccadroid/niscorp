import { countMechanism } from '../liveness';
import type { MechanismReport } from '../liveness';
import { CLOSE_INVALID_TOKEN } from '../protocol';
import type { ServerMessage } from '../protocol';
import { createPresenting } from './presenting';
import type { Presented } from './presenting';
import type { Connection, SocketConfig } from './socket';

export const DEFAULT_REVALIDATE_MS = 60 * 1000;

// Node keeps a timer's delay in 31 bits and cuts a longer one to 1 ms: an
// interval above this is no revalidation, as `0` is.
const MAX_INTERVAL_MS = 2 ** 31 - 1;

export type Credential = Presented | null;

// What the database tells of the sessions table: `changed` when it was written, `hearing` whether it is told at all.
export type SessionsTold = { changed: () => void; hearing: (heard: boolean) => void };

export type Revalidation = {
  track: (connection: Connection, credential: Credential) => void;
  release: (connection: Connection) => void;
  askAbout: (principal: string) => Promise<void>;
  sessionsTold: SessionsTold;
  // Its queries are the verifier's questions and the reads of when sessions end.
  report: () => MechanismReport;
  stop: () => Promise<void>;
};

export const createRevalidation = (config: Pick<SocketConfig, 'session' | 'revalidateMs' | 'remembered' | 'sessionsLastMs' | 'sweepsUnheard'>): Revalidation => {
  const presenting = createPresenting();
  const revalidateMs = config.revalidateMs ?? DEFAULT_REVALIDATE_MS;
  // A token's checks, one at a time: a check asked for while one runs runs after it, so a sign-out
  // that lands during an earlier check is still asked about.
  type TokenCheck = { timer?: ReturnType<typeof setTimeout>; running: boolean; then?: 'ask' | 'read' };
  const checks = new Map<string, TokenCheck>();
  let stopped = false;
  const count = countMechanism(revalidateMs);

  const forget = (connection: Connection): void => {
    const presented = presenting.delete(connection);
    if (presented === undefined) return;
    config.remembered?.release(presented.token, connection);
    if (presenting.presented(presented.token)) return;
    clearTimeout(checks.get(presented.token)?.timer);
    checks.delete(presented.token);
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

  const question = async (token: string, asked: readonly Connection[]): Promise<void> => {
    for (const connection of asked) asking.add(connection);
    try {
      count.queried();
      const resolved = await config.session(token);
      config.remembered?.settle(token, resolved);
      for (const connection of asked) {
        const presented = presenting.of(connection);
        if (presented?.token === token && presented.principal !== resolved) expire(connection);
      }
    } finally {
      for (const connection of asked) asking.delete(connection);
    }
  };

  const later = (token: string, entry: TokenCheck, inMs: number): void => {
    entry.timer = setTimeout(() => void check(token, 'ask'), Math.min(Math.max(inMs, 0), MAX_INTERVAL_MS));
    entry.timer.unref?.();
  };

  // `ask` puts the token to the verifier, then reads when its session ends and waits for that; `read` only
  // reads the end. A check that fails is made again a minute later: an unreachable store is not
  // evidence that a session ended, nor that it goes on.
  const running = new Set<Promise<void>>();
  const tracked = (work: Promise<void>): Promise<void> => {
    running.add(work);
    void work.finally(() => running.delete(work));
    return work;
  };

  const check = (token: string, how: 'ask' | 'read'): Promise<void> => tracked(checkNow(token, how));
  const checkNow = async (token: string, how: 'ask' | 'read'): Promise<void> => {
    const lastsMs = config.sessionsLastMs;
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
      if (!presenting.presented(token)) return;
      if (how === 'ask') await question(token, presenting.by(token));
      if (stopped || !presenting.presented(token)) return;
      count.queried();
      const remaining = (await lastsMs([token])).get(token) ?? null;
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
      else if (!presenting.presented(token)) {
        clearTimeout(entry.timer);
        checks.delete(token);
      } else if (then !== undefined) void check(token, then);
    }
  };

  // A pass asks about every token at once, one question for each, and waits for the answers until the next pass is due.
  // One that comes later is acted on when it comes.
  const revalidate = async (): Promise<void> => {
    const questions = presenting.tokens().flatMap((token) => {
      const asked = presenting.by(token).filter((connection) => !asking.has(connection));
      return asked.length === 0 ? [] : [{ token, asked }];
    });
    let due: ReturnType<typeof setTimeout> | undefined;
    const passDue = new Promise<false>((resolve) => {
      due = setTimeout(() => resolve(false), revalidateMs);
      due.unref?.();
    });
    const unanswered: unknown[] = [];
    try {
      await Promise.all(
        questions.map(async ({ token, asked }) => {
          const answer = question(token, asked);
          try {
            if (!(await Promise.race([answer.then(() => true), passDue]))) {
              answer.catch((error: unknown) =>
                console.error('[moss/socket] the session verifier could not be asked about a token after its pass went on. Its connections stay open and are asked again:', error),
              );
            }
          } catch (error) {
            // An unreachable verifier is not evidence that a session ended: the
            // connection stays, and is asked about again next pass.
            unanswered.push(...asked.map(() => error));
          }
        }),
      );
    } finally {
      clearTimeout(due);
    }
    if (unanswered.length > 0) {
      const asked = questions.flatMap((question) => question.asked).length;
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
      await tracked(revalidate());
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
  const sweep = (on: boolean): void => {
    if (sweeper !== undefined) clearInterval(sweeper);
    sweeper = undefined;
    if (!on || stopped || !(revalidateMs > 0 && revalidateMs <= MAX_INTERVAL_MS)) return;
    sweeper = setInterval(() => {
      count.timerRun();
      void pass();
    }, revalidateMs);
    sweeper.unref?.();
  };
  const sweepsAlways = config.sweepsUnheard !== true;
  sweep(sweepsAlways);

  // Somebody's session may have ended or moved: every open token's end is read in one query. A token with no row is
  // put to the verifier; one whose check runs is read again after it.
  const readAll = (): Promise<void> => tracked(readAllNow());
  const readAllNow = async (): Promise<void> => {
    const lastsMs = config.sessionsLastMs;
    const tokens = presenting.tokens();
    if (lastsMs === undefined || stopped || tokens.length === 0) return;
    let ends: ReadonlyMap<string, number>;
    try {
      count.queried();
      ends = await lastsMs(tokens);
    } catch (error) {
      console.error('[moss/socket] could not read when the open sessions end. Each is read again on its own:', error);
      for (const token of tokens) void check(token, 'read');
      return;
    }
    for (const token of tokens) {
      const entry = checks.get(token);
      if (stopped || !presenting.presented(token)) continue;
      if (entry?.running === true) {
        entry.then ??= 'read';
        continue;
      }
      const remaining = ends.get(token);
      if (remaining === undefined || entry === undefined) {
        void check(token, remaining === undefined ? 'ask' : 'read');
        continue;
      }
      clearTimeout(entry.timer);
      later(token, entry, remaining);
    }
  };

  return {
    track: (connection, credential) => {
      if (credential === null || presenting.of(connection)?.token !== credential.token) forget(connection);
      if (credential === null) return;
      presenting.set(connection, credential);
      if (!checks.has(credential.token)) void check(credential.token, 'read');
      // A token is taken as verified for as long as a connection holds it only
      // where that connection is asked about it again.
      if (sweepsAlways && sweeper !== undefined) config.remembered?.hold(credential.token, credential.principal, connection, revalidateMs);
    },
    release: forget,
    askAbout: async (principal) => {
      await Promise.all(presenting.tokensOf(principal).map((token) => check(token, 'ask')));
    },
    // While the database is not heard, the minute pass asks about every token; once it is again, every end is read.
    sessionsTold: {
      changed: () => {
        count.told();
        void readAll();
      },
      hearing: (heard) => {
        if (sweepsAlways) return;
        count.hearing(heard);
        sweep(!heard);
        if (heard) void readAll();
      },
    },
    report: count.report,
    stop: async () => {
      stopped = true;
      sweep(false);
      for (const entry of checks.values()) clearTimeout(entry.timer);
      checks.clear();
      await Promise.all(running);
    },
  };
};
