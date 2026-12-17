import { describe, it, expect, vi, afterEach } from 'vitest';
import { sessionCookies } from '../src/identity';
import { CLOSE_AT_CAPACITY, CLOSE_INVALID_TOKEN, PROTOCOL, ServerMessageSchema, offerToken } from '../src/protocol';
import type { ServerMessage } from '../src/protocol';
import type { NiscRuntime } from '../src/runtime';
import { buildSocket } from '../src/server/server';
import { visitorReader } from '../src/socket';
import type { Connection } from '../src/socket';

const SOCKET = `/socket?protocol=${PROTOCOL}`;

const terminal = (upgrade?: Connection['upgrade']): Connection & { sent: ServerMessage[]; closed: number[] } => {
  const sent: ServerMessage[] = [];
  const closed: number[] = [];
  return {
    sent,
    closed,
    send: (text) => void sent.push(ServerMessageSchema.parse(JSON.parse(text))),
    close: (code) => void closed.push(code ?? 1000),
    onMessage: () => undefined,
    onClose: () => undefined,
    ...(upgrade === undefined ? {} : { upgrade }),
  };
};
const helloOf = (connection: { sent: ServerMessage[] }): string | null | undefined => connection.sent.flatMap((message) => (message.type === 'hello' ? [message.principal] : []))[0];
const errorsOf = (connection: { sent: ServerMessage[] }): string[] => connection.sent.flatMap((message) => (message.type === 'error' ? [message.code] : []));

const socketOf = (runtime: Partial<NiscRuntime>, tokens: Map<string, string> = new Map(), asked: string[] = []) => {
  const session = { attach: () => undefined, detach: () => undefined, resync: () => undefined, dispatch: () => undefined, publish: () => undefined, reset: () => undefined, back: () => false, popTo: () => undefined };
  return buildSocket({
    runtime: { pool: { query: async () => ({ rows: [] }) }, session: 'dev-open', ...runtime },
    session: (token) => {
      asked.push(token);
      return tokens.get(token) ?? null;
    },
    identity: { resolve: async () => ({ roles: ['public'], scope: {}, installed: undefined, memoKey: 'public' }) },
    running: { catalogFor: () => ({ ids: ['home'], hash: 'h' }) },
    hosts: {
      shells: { session: async () => ({ ...session, shell: Object.create(null) }), snapshot: () => Promise.reject(new Error('not asked here')), deliver: () => false, list: () => [], reset: () => false },
      pageAt: () => undefined,
    },
    visitorOf: visitorReader({}),
  });
};

afterEach(() => {
  vi.useRealTimers();
});

describe('the socket, as the server stands it up — what the runtime says reaches it', () => {
  it('`runtime.anonymousShellMax` is how many shells for nobody are alive at once', async () => {
    const socket = socketOf({ anonymousShellMax: 1 });
    try {
      const [first, second] = [terminal(), terminal()];
      await socket(SOCKET, first);
      await socket(SOCKET, second);
      expect([helloOf(first), errorsOf(first), first.closed]).toEqual([null, [], []]);
      expect([helloOf(second), errorsOf(second), second.closed]).toEqual([undefined, ['at_capacity'], [CLOSE_AT_CAPACITY]]);
    } finally {
      socket.stop();
    }
  });

  it('`runtime.origins` lists the origins whose page is the app’s own', async () => {
    const tokens = new Map([['the-token', 'usr_1']]);
    const cookie = sessionCookies('https://app.example', 'the-token').map((written) => written.split(';')[0]).join('; ');
    const asked = (): Connection['upgrade'] => ({ offered: offerToken(null), origin: 'https://app.example', host: 'internal:8787', cookie, answer: () => undefined });

    const listed = socketOf({ origins: ['https://app.example'] }, tokens);
    const unlisted = socketOf({}, tokens);
    try {
      const [own, foreign] = [terminal(asked()), terminal(asked())];
      await listed(SOCKET, own);
      await unlisted(SOCKET, foreign);
      expect(helloOf(own)).toBe('usr_1');
      expect(helloOf(foreign)).toBeNull();
    } finally {
      listed.stop();
      unlisted.stop();
    }
  });

  it('`runtime.sessionRevalidateMs` is how often a live connection’s token is asked about again', async () => {
    vi.useFakeTimers();
    const tokens = new Map([['the-token', 'usr_1']]);
    const socket = socketOf({ sessionRevalidateMs: 2_000 }, tokens);
    try {
      const connection = terminal({ offered: offerToken('the-token') });
      await socket(SOCKET, connection);
      expect(helloOf(connection)).toBe('usr_1');

      tokens.delete('the-token');
      await vi.advanceTimersByTimeAsync(1_900);
      expect(connection.closed).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      expect(errorsOf(connection)).toEqual(['invalid_token']);
      expect(connection.closed).toEqual([CLOSE_INVALID_TOKEN]);
    } finally {
      socket.stop();
    }
  });

  const sessionsEnding = (inMs: number) => {
    const read: string[] = [];
    return { read, pool: { query: async (sql: string) => (read.push(sql), { rows: [{ remaining: inMs }] }) } };
  };

  it('with moss’s sessions and no fabric, a live connection’s token is asked about at its session’s end, and at no minute before', async () => {
    vi.useFakeTimers();
    const tokens = new Map([['the-token', 'usr_1']]);
    const asked: string[] = [];
    const store = sessionsEnding(10 * 60_000);
    const socket = socketOf({ session: 'sessions', pool: store.pool }, tokens, asked);
    try {
      const connection = terminal({ offered: offerToken('the-token') });
      await socket(SOCKET, connection);
      expect(helloOf(connection)).toBe('usr_1');

      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
      expect([asked.length, store.read.length, connection.closed]).toEqual([1, 1, []]);
      tokens.delete('the-token');
      await vi.advanceTimersByTimeAsync(1);
      expect(asked.length).toBe(2);
      expect(connection.closed).toEqual([CLOSE_INVALID_TOKEN]);
    } finally {
      socket.stop();
    }
  });

  it('with a fabric, other processes may sign somebody out: a live connection’s token is asked about every minute', async () => {
    vi.useFakeTimers();
    const tokens = new Map([['the-token', 'usr_1']]);
    const asked: string[] = [];
    const fabric = { publish: () => undefined, subscribe: () => () => undefined };
    const socket = socketOf({ session: 'sessions', pool: sessionsEnding(10 * 60_000).pool, fabric }, tokens, asked);
    try {
      await socket(SOCKET, terminal({ offered: offerToken('the-token') }));
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(asked.length).toBe(4);
    } finally {
      socket.stop();
    }
  });

  it('told that somebody’s sessions may have ended, every connection of theirs asks the store at once', async () => {
    const tokens = new Map([['ada-phone', 'usr_ada'], ['ada-desk', 'usr_ada'], ['ben', 'usr_ben']]);
    const socket = socketOf({ session: 'sessions', pool: sessionsEnding(10 * 60_000).pool }, tokens);
    try {
      const phone = terminal({ offered: offerToken('ada-phone') });
      const desk = terminal({ offered: offerToken('ada-desk') });
      const ben = terminal({ offered: offerToken('ben') });
      for (const connection of [phone, desk, ben]) await socket(SOCKET, connection);
      tokens.delete('ada-phone');
      tokens.delete('ada-desk');
      tokens.delete('ben');
      await socket.askAbout('usr_ada');
      expect([phone.closed, desk.closed, ben.closed]).toEqual([[CLOSE_INVALID_TOKEN], [CLOSE_INVALID_TOKEN], []]);
    } finally {
      socket.stop();
    }
  });
});
