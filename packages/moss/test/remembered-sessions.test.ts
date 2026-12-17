import { describe, it, expect, vi, afterEach } from 'vitest';
import { scopeGrants } from '@niscorp/vex';
import { createDataWith } from '../src/data/data';
import { featureTablesOf } from '../src/data/migrate';
import { createGrammarUpgrader } from '../src/data/engine';
import { rememberSessions } from '../src/identity';
import type { FunctionSession, NiscApp } from '../src/manifest';
import type { NiscRuntime, SessionVerifier } from '../src/runtime';
import { assembleServer } from '../src/server/server';
import { createSocket } from '../src/socket';
import type { Connection } from '../src/socket';
import { CLOSE_INVALID_TOKEN, PROTOCOL, offerToken } from '../src/protocol';
import { engineDouble, nothingSavedIn } from './data-double';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const clock = () => {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => (t += ms) };
};

const counting = (answer: (token: string) => string | null) => {
  const asked: string[] = [];
  const verify: SessionVerifier = (token) => {
    asked.push(token);
    return answer(token);
  };
  return { asked, verify };
};

const whoseToken = (token: string): string | null => (token.startsWith('t_') ? token.slice(2) : null);

describe('a token this process verified', () => {
  it('is asked about once for every ask within `forMs`, then again', async () => {
    const c = clock();
    const store = counting(whoseToken);
    const remembered = rememberSessions({ verify: store.verify, forMs: 5_000, now: c.now });

    expect(await Promise.all([remembered.lookUp('t_ada'), remembered.lookUp('t_ada')])).toEqual(['ada', 'ada']);
    c.advance(4_999);
    expect(await remembered.lookUp('t_ada')).toBe('ada');
    expect(store.asked).toEqual(['t_ada']);

    c.advance(1);
    expect(await remembered.lookUp('t_ada')).toBe('ada');
    expect(store.asked).toEqual(['t_ada', 't_ada']);
  });

  it('a refusal is not kept, and neither is a failure', async () => {
    let up = false;
    const store = counting((token) => {
      if (!up) throw new Error('no database');
      return token === 't_ada' ? null : whoseToken(token);
    });
    const remembered = rememberSessions({ verify: store.verify, forMs: 5_000 });

    await expect(remembered.lookUp('t_ben')).rejects.toThrow('no database');
    up = true;
    expect(await remembered.lookUp('t_ben')).toBe('ben');
    expect(await remembered.lookUp('t_ada')).toBeNull();
    expect(await remembered.lookUp('t_ada')).toBeNull();
    expect(store.asked).toEqual(['t_ben', 't_ben', 't_ada', 't_ada']);
  });

  it('held by a connection, each answer of the store keeps it for one more ask and `forMs`; without one it goes', async () => {
    const c = clock();
    const store = counting(whoseToken);
    const remembered = rememberSessions({ verify: store.verify, forMs: 5_000, now: c.now });
    const connection = {};

    await remembered.lookUp('t_ada');
    remembered.hold('t_ada', 'ada', connection, 60_000);
    c.advance(60_000);
    remembered.settle('t_ada', 'ada');
    c.advance(64_999);
    expect(await remembered.lookUp('t_ada')).toBe('ada');
    expect(store.asked).toHaveLength(1);

    c.advance(1);
    expect(await remembered.lookUp('t_ada')).toBe('ada');
    expect(store.asked).toHaveLength(2);

    remembered.settle('t_ada', null);
    expect(remembered.size()).toBe(0);
  });

  it('a connection that comes while the store does not answer keeps it no longer than the last answer allows', async () => {
    const c = clock();
    const store = counting(whoseToken);
    const remembered = rememberSessions({ verify: store.verify, forMs: 5_000, now: c.now });

    await remembered.lookUp('t_ada');
    remembered.hold('t_ada', 'ada', {}, 60_000);
    c.advance(60_000);
    remembered.hold('t_ada', 'ada', {}, 60_000);
    c.advance(4_999);
    expect(await remembered.lookUp('t_ada')).toBe('ada');
    remembered.hold('t_ada', 'ada', {}, 60_000);
    c.advance(1);
    await remembered.lookUp('t_ada');
    expect(store.asked).toEqual(['t_ada', 't_ada']);
  });

  it('let go by its last connection, it is kept no more than `forMs`', async () => {
    const c = clock();
    const store = counting(whoseToken);
    const remembered = rememberSessions({ verify: store.verify, forMs: 5_000, now: c.now });
    const one = {};
    const other = {};

    await remembered.lookUp('t_ada');
    remembered.hold('t_ada', 'ada', one, 60_000);
    remembered.hold('t_ada', 'ada', other, 60_000);
    c.advance(30_000);
    remembered.release('t_ada', one);
    c.advance(20_000);
    expect(await remembered.lookUp('t_ada')).toBe('ada');
    remembered.release('t_ada', other);
    c.advance(5_000);
    expect(await remembered.lookUp('t_ada')).toBe('ada');
    expect(store.asked).toEqual(['t_ada', 't_ada']);
  });

  it('forgetting a principal forgets every token of theirs, and nobody else’s', async () => {
    const store = counting((token) => (token.startsWith('a') ? 'ada' : 'ben'));
    const remembered = rememberSessions({ verify: store.verify, forMs: 5_000 });
    for (const token of ['a_phone', 'a_laptop', 'b_phone']) await remembered.lookUp(token);
    store.asked.length = 0;
    remembered.forgetPrincipal('ada');
    for (const token of ['a_phone', 'a_laptop', 'b_phone']) await remembered.lookUp(token);
    expect(store.asked).toEqual(['a_phone', 'a_laptop']);
  });

  it('an answer read before a forget is handed on but not kept, and nobody asking after it joins it', async () => {
    const store = { answers: [] as ((principal: string | null) => void)[], asked: 0 };
    const remembered = rememberSessions({
      verify: () => {
        store.asked += 1;
        return new Promise<string | null>((answer) => store.answers.push(answer));
      },
      forMs: 5_000,
    });

    const before = remembered.lookUp('t_ada');
    await Promise.resolve();
    remembered.forgetPrincipal('ada');
    const after = remembered.lookUp('t_ada');
    store.answers[0]?.('ada');
    expect(await before).toBe('ada');
    expect(store.asked).toBe(2);
    store.answers[1]?.(null);
    expect(await after).toBeNull();
    expect(remembered.size()).toBe(0);
  });
});

class FakeConnection implements Connection {
  closed?: { code?: number };
  upgrade?: NonNullable<Connection['upgrade']>;
  private onCls?: () => void;
  offering(token: string): this {
    this.upgrade = { offered: offerToken(token) };
    return this;
  }
  send(): void {}
  close(code?: number): void {
    this.closed = { code };
    this.onCls?.();
  }
  onMessage(): void {}
  onClose(fn: () => void): void {
    this.onCls = fn;
  }
}

describe('a token a connection holds', () => {
  it('is taken as verified while the socket asks the store about it each pass; a sign-out there closes it and is forgotten', async () => {
    vi.useFakeTimers();
    const revoked = new Set<string>();
    const store = counting((token) => (revoked.has(token) ? null : whoseToken(token)));
    const remembered = rememberSessions({ verify: store.verify, forMs: 5_000 });
    const accept = createSocket({ session: store.verify, remembered, catalog: () => ({ ids: [], hash: '' }), revalidateMs: 60_000 });
    try {
      const connection = new FakeConnection().offering('t_ada');
      await accept(`/socket?protocol=${PROTOCOL}`, connection);
      expect(store.asked).toEqual(['t_ada']);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(await remembered.lookUp('t_ada')).toBe('ada');
      expect(store.asked).toEqual(['t_ada']);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(store.asked).toEqual(['t_ada', 't_ada']);
      revoked.add('t_ada');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connection.closed?.code).toBe(CLOSE_INVALID_TOKEN);
      expect(await remembered.lookUp('t_ada')).toBeNull();
    } finally {
      accept.stop();
    }
  });
});

describe('a token a connection holds, when the socket does not ask again', () => {
  it('with `revalidateMs: 0` it is kept for `forMs` only', async () => {
    const c = clock();
    const store = counting(whoseToken);
    const remembered = rememberSessions({ verify: store.verify, forMs: 5_000, now: c.now });
    const accept = createSocket({ session: store.verify, remembered, catalog: () => ({ ids: [], hash: '' }), revalidateMs: 0 });
    try {
      await accept(`/socket?protocol=${PROTOCOL}`, new FakeConnection().offering('t_ada'));
      c.advance(5_000);
      await remembered.lookUp('t_ada');
      expect(store.asked).toEqual(['t_ada', 't_ada']);
    } finally {
      accept.stop();
    }
  });

  it('while the store fails, it is kept one ask and `forMs` after the last answer, then asked about again', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let up = true;
    const store = counting((token) => {
      if (!up) throw new Error('no database');
      return whoseToken(token);
    });
    const remembered = rememberSessions({ verify: store.verify, forMs: 5_000 });
    const accept = createSocket({ session: store.verify, remembered, catalog: () => ({ ids: [], hash: '' }), revalidateMs: 60_000 });
    try {
      await accept(`/socket?protocol=${PROTOCOL}`, new FakeConnection().offering('t_ada'));
      up = false;
      await vi.advanceTimersByTimeAsync(64_999);
      expect(await remembered.lookUp('t_ada')).toBe('ada');
      await vi.advanceTimersByTimeAsync(1);
      await expect(remembered.lookUp('t_ada')).rejects.toThrow('no database');
    } finally {
      accept.stop();
    }
  });
});

const appWith = (more: Partial<NiscApp>): NiscApp => ({
  charter: { public: ['home'], member: ['home'] },
  actions: { home: { id: 'home' } },
  shell: { canvases: [{ id: 'main', initial: 'home' }] },
  identity: { resolve: async () => ({ roles: ['member'], scope: {} }) },
  ...more,
});

const assemble = async (app: NiscApp, more: Partial<NiscRuntime>, session: SessionVerifier = whoseToken, revokeSessions?: (principal: string) => Promise<void>) => {
  const double = await engineDouble();
  const data = nothingSavedIn(
    createDataWith(
      { engine: double.engine, adapter: double.adapter, grants: scopeGrants([]), grammars: await createGrammarUpgrader({}), upgradeStore: async () => undefined, askFirst: double.askFirst },
      { db: double.db, charter: app.charter, featureTables: featureTablesOf(app) },
    ),
  );
  return assembleServer({ app, runtime: { pool: { query: async () => ({ rows: [] }) }, db: double.db, session: 'dev-open', ...more }, session, revokeSessions, data });
};

const resolving = () => {
  const resolved: string[] = [];
  const app = appWith({
    identity: {
      resolve: async (principal) => {
        resolved.push(principal);
        return { roles: ['member'], scope: {} };
      },
    },
  });
  return { app, resolved };
};

describe('the server, assembled — `identityRevalidateMs`', () => {
  it('`0` keeps who somebody is past a minute, until `invalidateIdentity`', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { app, resolved } = resolving();
    const server = await assemble(app, { identityRevalidateMs: 0 });
    try {
      await server.identity('i_mara');
      vi.setSystemTime(Date.now() + 61_000);
      await server.identity('i_mara');
      expect(resolved).toEqual(['i_mara']);

      server.invalidateIdentity('i_mara');
      await server.identity('i_mara');
      expect(resolved).toEqual(['i_mara', 'i_mara']);
    } finally {
      server.close();
    }
  });

  it('left out, who somebody is is resolved again after `sessionRevalidateMs`, as before', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { app, resolved } = resolving();
    const server = await assemble(app, {});
    try {
      await server.identity('i_mara');
      vi.setSystemTime(Date.now() + 61_000);
      await server.identity('i_mara');
      expect(resolved).toEqual(['i_mara', 'i_mara']);
    } finally {
      server.close();
    }
  });

  it('a negative number or something else is refused at boot', async () => {
    for (const wrong of [-1, Number.NaN, '0']) {
      await expect(assemble(appWith({}), { identityRevalidateMs: wrong as number })).rejects.toThrow('`runtime.identityRevalidateMs`');
    }
  });
});

const asMara = { headers: { authorization: 'Bearer t_i_mara' } };

describe('the server, assembled — `sessionRememberMs`', () => {
  it('several requests with one token look it up once, and after the time again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const store = counting(whoseToken);
    const server = await assemble(appWith({}), { sessionRememberMs: 5_000 }, store.verify);
    try {
      for (let i = 0; i < 3; i += 1) expect((await server.request('/catalog', asMara)).status).toBe(200);
      expect(store.asked).toEqual(['t_i_mara']);
      vi.setSystemTime(Date.now() + 5_000);
      expect((await server.request('/catalog', asMara)).status).toBe(200);
      expect(store.asked).toEqual(['t_i_mara', 't_i_mara']);
    } finally {
      server.close();
    }
  });

  it('left out, every request looks its token up, as before', async () => {
    const store = counting(whoseToken);
    const server = await assemble(appWith({}), {}, store.verify);
    try {
      for (let i = 0; i < 3; i += 1) await server.request('/catalog', asMara);
      expect(store.asked).toHaveLength(3);
    } finally {
      server.close();
    }
  });

  it('a token revoked through a function’s session is refused on its next request', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const revoked = new Set<string>();
    const sessions = new Map<string | null, FunctionSession>();
    const app = appWith({
      functions: (session) => {
        sessions.set(session.principal, session);
        return {};
      },
    });
    const server = await assemble(app, { sessionRememberMs: 5_000 }, (token) => (revoked.has(whoseToken(token) ?? '') ? null : whoseToken(token)), async (principal) => {
      revoked.add(principal);
    });
    try {
      expect((await server.request('/catalog', asMara)).status).toBe(200);
      await server.shells?.session('t_i_mara', 'i_mara');
      await sessions.get('i_mara')?.revoke();
      expect((await server.request('/catalog', asMara)).status).toBe(401);
    } finally {
      server.close();
    }
  });

  it('an ask made while the sign-out is still being written is not kept past it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const revoked = new Set<string>();
    const sessions = new Map<string | null, FunctionSession>();
    const app = appWith({
      functions: (session) => {
        sessions.set(session.principal, session);
        return {};
      },
    });
    const server = await assemble(app, { sessionRememberMs: 5_000 }, (token) => (revoked.has(whoseToken(token) ?? '') ? null : whoseToken(token)), async (principal) => {
      expect((await server.request('/catalog', asMara)).status).toBe(200);
      revoked.add(principal);
    });
    try {
      await server.shells?.session('t_i_mara', 'i_mara');
      await sessions.get('i_mara')?.revoke();
      expect((await server.request('/catalog', asMara)).status).toBe(401);
    } finally {
      server.close();
    }
  });

  it('with a verifier of the app’s own, a sign-out through a function’s session forgets the tokens all the same', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const revoked = new Set<string>();
    const sessions = new Map<string | null, FunctionSession>();
    const app = appWith({
      functions: (session) => {
        sessions.set(session.principal, session);
        return {};
      },
    });
    const server = await assemble(app, { sessionRememberMs: 5_000 }, (token) => (revoked.has(token) ? null : whoseToken(token)));
    try {
      expect((await server.request('/catalog', asMara)).status).toBe(200);
      await server.shells?.session('t_i_mara', 'i_mara');
      revoked.add('t_i_mara');
      await sessions.get('i_mara')?.revoke();
      expect((await server.request('/catalog', asMara)).status).toBe(401);
    } finally {
      server.close();
    }
  });

  it('a principal named to `invalidateIdentity` has their tokens asked about again', async () => {
    const revoked = new Set<string>();
    const server = await assemble(appWith({}), { sessionRememberMs: 5_000 }, (token) => (revoked.has(token) ? null : whoseToken(token)));
    try {
      expect((await server.request('/catalog', asMara)).status).toBe(200);
      revoked.add('t_i_mara');
      expect((await server.request('/catalog', asMara)).status).toBe(200);
      server.invalidateIdentity('i_mara');
      expect((await server.request('/catalog', asMara)).status).toBe(401);
    } finally {
      server.close();
    }
  });

  it('a principal named to `invalidateIdentity` has their open connections asked about at once, with no poll', async () => {
    const revoked = new Set<string>();
    const server = await assemble(appWith({}), { session: 'sessions' }, (token) => (revoked.has(token) ? null : whoseToken(token)));
    try {
      const connection = new FakeConnection().offering('t_i_mara');
      await server.socket(`/socket?protocol=${PROTOCOL}`, connection);
      revoked.add('t_i_mara');
      server.invalidateIdentity('i_mara');
      await vi.waitFor(() => expect(connection.closed?.code).toBe(CLOSE_INVALID_TOKEN));
    } finally {
      server.close();
    }
  });

  it('a sign-out through a function’s session asks every other connection of that person at once', async () => {
    const revoked = new Set<string>();
    const sessions = new Map<string | null, FunctionSession>();
    const app = appWith({
      functions: (session) => {
        sessions.set(session.principal, session);
        return {};
      },
      pages: { card: { path: '/card', canvases: [{ id: 'main', initial: 'home' }] } },
    });
    const server = await assemble(app, { session: 'sessions' }, (token) => (revoked.has(whoseToken(token) ?? '') ? null : whoseToken(token)), async (principal) => {
      revoked.add(principal);
    });
    try {
      const page = new FakeConnection().offering('t_i_mara');
      await server.socket(`/socket?protocol=${PROTOCOL}&path=${encodeURIComponent('/card')}`, page);
      await server.shells?.session('t_i_mara', 'i_mara');
      await sessions.get('i_mara')?.revoke();
      await vi.waitFor(() => expect(page.closed?.code).toBe(CLOSE_INVALID_TOKEN));
    } finally {
      server.close();
    }
  });

  it('a negative number, Infinity or something else is refused at boot', async () => {
    for (const wrong of [-1, Infinity, Number.NaN, '5000']) {
      await expect(assemble(appWith({}), { sessionRememberMs: wrong as number })).rejects.toThrow('`runtime.sessionRememberMs`');
    }
  });
});
