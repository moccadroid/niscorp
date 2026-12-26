import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLOSE_INVALID_TOKEN } from '../src/protocol';
import { createRevalidation } from '../src/socket/revalidation';
import type { Connection } from '../src/socket';

type Terminal = Connection & { closes: (number | undefined)[] };
const terminal = (): Terminal => {
  const closes: (number | undefined)[] = [];
  return { closes, send: () => undefined, close: (code) => void closes.push(code), onMessage: () => undefined, onClose: () => undefined };
};

const HOUR = 60 * 60_000;
// The store of moss's own sessions: who a token is, and for as long as it is somebody, that its session goes on.
const standing = (tokens: Map<string, string>, answers: { before?: () => Promise<void> } = {}) => {
  const released: string[] = [];
  const revalidation = createRevalidation({
    session: async (token) => {
      await answers.before?.();
      return tokens.get(token) ?? null;
    },
    sessionsLastMs: async (asked) => new Map(asked.flatMap((token) => (tokens.has(token) ? [[token, HOUR] as const] : []))),
    sweepsUnheard: true,
    remembered: { lookUp: async () => null, hold: () => undefined, release: (token) => void released.push(token), settle: () => undefined },
  });
  return { revalidation, released };
};
const settled = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

afterEach(() => {
  vi.useRealTimers();
});

describe('revalidation — which connections a token’s end closes', () => {
  it('whatever was tracked, tracked again, moved to another token or released, all that present an ended token are closed, and nobody else', async () => {
    vi.useFakeTimers();
    let seed = 7;
    const draw = (below: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * below);
    };
    for (let round = 0; round < 40; round += 1) {
      const tokens = new Map<string, string>(Array.from({ length: 6 }, (_, n) => [`token-${n}`, `person-${n % 4}`]));
      const { revalidation } = standing(tokens);
      const terminals = Array.from({ length: 12 }, terminal);
      const presented = new Map<Terminal, string | null>();
      for (let step = 0; step < 80; step += 1) {
        const connection = terminals[draw(terminals.length)];
        if (connection === undefined) continue;
        const token = `token-${draw(6)}`;
        const does = draw(8);
        if (does < 2) {
          revalidation.release(connection);
          presented.delete(connection);
        } else if (does === 2) {
          revalidation.track(connection, null);
          presented.set(connection, null);
        } else {
          revalidation.track(connection, { token, principal: tokens.get(token) ?? '' });
          presented.set(connection, token);
        }
        if (draw(3) === 0) await settled();
      }
      const ended = new Set([`token-${draw(6)}`, `token-${draw(6)}`]);
      for (const token of ended) tokens.delete(token);
      revalidation.sessionsTold.changed();
      await settled();
      for (const connection of terminals) {
        const token = presented.get(connection);
        expect(connection.closes).toEqual(typeof token === 'string' && ended.has(token) ? [CLOSE_INVALID_TOKEN] : []);
      }
      await revalidation.stop();
    }
  });

  it('a connection that moved to another token while the first was asked about is judged by the one it presents', async () => {
    vi.useFakeTimers();
    const answer: { give: () => void } = { give: () => undefined };
    const tokens = new Map([['old', 'ada'], ['new', 'ada']]);
    const { revalidation, released } = standing(tokens, { before: () => new Promise((resolve) => (answer.give = resolve)) });
    const [moved, stayed, left] = [terminal(), terminal(), terminal()];
    for (const connection of [moved, stayed, left]) revalidation.track(connection, { token: 'old', principal: 'ada' });
    await settled();
    tokens.delete('old');
    void revalidation.askAbout('ada');
    await settled();
    revalidation.track(moved, { token: 'new', principal: 'ada' });
    revalidation.release(left);
    revalidation.release(left);
    answer.give();
    await settled();
    expect([moved.closes, stayed.closes, left.closes]).toEqual([[], [CLOSE_INVALID_TOKEN], []]);
    expect(released).toEqual(['old', 'old', 'old']);

    tokens.delete('new');
    revalidation.sessionsTold.changed();
    await settled();
    answer.give();
    await settled();
    expect(moved.closes).toEqual([CLOSE_INVALID_TOKEN]);
    await revalidation.stop();
  });

  it('a token nothing presents any more is not waited on', async () => {
    vi.useFakeTimers();
    const { revalidation } = standing(new Map([['one', 'ada']]));
    const [first, second] = [terminal(), terminal()];
    for (const connection of [first, second]) revalidation.track(connection, { token: 'one', principal: 'ada' });
    await settled();
    revalidation.release(first);
    expect(vi.getTimerCount()).toBe(1);
    revalidation.release(second);
    expect(vi.getTimerCount()).toBe(0);
    await revalidation.stop();
  });

  it('a write to the sessions costs about as much for each session open as for one, not all of them again for each', async () => {
    const tokens = new Map<string, string>(Array.from({ length: 8000 }, (_, n) => [`token-${n}`, `person-${n}`]));
    const { revalidation } = standing(tokens);
    for (const [token, principal] of tokens) revalidation.track(terminal(), { token, principal });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const from = process.cpuUsage();
    revalidation.sessionsTold.changed();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const { user, system } = process.cpuUsage(from);
    expect((user + system) / 1000).toBeLessThan(500);
    await revalidation.stop();
  }, 60_000);
});
