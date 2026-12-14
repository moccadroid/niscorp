import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { VEX_LIVE_ENV } from '@niscorp/vex/hono';
import type { Env } from '../src/server/moss-server';
import { createInternalWire } from '../src/server/hosts';
import { authentication } from '../src/server/routes';

const liveOf = (env: unknown): { signal: AbortSignal } | undefined => {
  if (env === null || typeof env !== 'object' || !(VEX_LIVE_ENV in env)) return undefined;
  const live: unknown = Reflect.get(env, VEX_LIVE_ENV);
  if (live === null || typeof live !== 'object' || !('signal' in live) || !(live.signal instanceof AbortSignal)) return undefined;
  return { signal: live.signal };
};

const serverSaying = () => {
  const server = new Hono<Env>();
  const followed: ({ signal: AbortSignal } | undefined)[] = [];
  server.all('/who', async (c) => c.json({ authorization: c.req.header('authorization') ?? null, method: c.req.method, sent: await c.req.text() }));
  server.post('/api/vex', (c) => {
    followed.push(liveOf(c.env));
    return c.json({ result: [{ id: 1 }], meta: { cache: 'hit' } });
  });
  server.post('/api/refused/vex', (c) => {
    followed.push(liveOf(c.env));
    return c.json({ error: 'forbidden', message: 'Not yours to read.' }, 403);
  });
  return { wire: createInternalWire(server), followed };
};

describe('the server’s own wire — who a call is made as', () => {
  it('a session’s call carries its token as a Bearer, and nobody’s carries none', async () => {
    const { wire } = serverSaying();
    expect(await (await wire('the-sessions-token')('/who')).json()).toMatchObject({ authorization: 'Bearer the-sessions-token', method: 'GET' });
    expect(await (await wire(null)('/who')).json()).toMatchObject({ authorization: null });
  });

  it.each([['Authorization'], ['authorization']])('an endpoint that declares its own `%s` is still made as the session', async (name) => {
    const { wire } = serverSaying();
    const answered = await wire('the-sessions-token')('/who', { method: 'POST', headers: { [name]: 'Bearer somebody-elses', 'content-type': 'application/json' }, body: '{"n":1}' });
    expect(await answered.json()).toEqual({ authorization: 'Bearer the-sessions-token', method: 'POST', sent: '{"n":1}' });
    expect(await (await wire(null)('/who', { headers: { [name]: 'Bearer somebody-elses' } })).json()).toMatchObject({ authorization: 'Bearer somebody-elses' });
  });
});

describe('the server’s own wire — who looks the session up', () => {
  const server = () => {
    const asked: ((principal: string | null) => void)[] = [];
    const made = new Hono<Env>();
    made.use('*', authentication({ session: () => new Promise((resolve) => asked.push(resolve)), credentials: [], resolve: async () => ({ roles: [], scope: {}, installed: undefined, memoKey: '' }) }));
    made.all('*', (c) => c.json({ result: c.get('principal') }));
    const answerAll = (principal: string | null): void => asked.splice(0).forEach((answer) => answer(principal));
    return { made, asked, answerAll, wire: createInternalWire(made) };
  };
  const read = () => ({ method: 'POST', body: '{}', signal: new AbortController().signal });

  it('reads one shell makes at one moment ask once, and the next asks again', async () => {
    const { asked, answerAll, wire } = server();
    const shell = wire('t');
    const together = [shell('/a/vex', read()), shell('/a/vex', read()), shell('/a/vex', read())];
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    answerAll('ada');
    expect(await Promise.all((await Promise.all(together)).map((answer) => answer.json()))).toEqual(['ada', 'ada', 'ada']);

    const next = shell('/a/vex', read());
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    answerAll(null);
    expect((await next).status).toBe(401);
  });

  it('a lookup that is never answered stops no later read', async () => {
    const { asked, answerAll, wire } = server();
    const shell = wire('t');
    void shell('/a/vex', read());
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    asked.length = 0;
    const later = shell('/a/vex', read());
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    answerAll('ada');
    expect(await (await later).json()).toBe('ada');
  });

  it('a failed lookup fails those reads, and is not what the next is answered', async () => {
    let up = false;
    const made = new Hono<Env>();
    made.use('*', authentication({ session: () => { if (!up) throw new Error('no database'); return 'ada'; }, credentials: [], resolve: async () => ({ roles: [], scope: {}, installed: undefined, memoKey: '' }) }));
    made.all('*', (c) => c.json({ result: c.get('principal') }));
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const shell = createInternalWire(made)('t');
    expect((await Promise.all([shell('/a/vex', read()), shell('/a/vex', read())])).map((answer) => answer.status)).toEqual([500, 500]);
    said.mockRestore();
    up = true;
    await new Promise((resolve) => setImmediate(resolve));
    expect(await (await shell('/a/vex', read())).json()).toBe('ada');
  });

  it('reads of a shell for nobody that name a token of their own each ask for it', async () => {
    const made = new Hono<Env>();
    made.use('*', authentication({ session: async (token) => token, credentials: [], resolve: async () => ({ roles: [], scope: {}, installed: undefined, memoKey: '' }) }));
    made.all('*', (c) => c.json({ result: c.get('principal') }));
    const shell = createInternalWire(made)(null);
    const named = (token: string) => shell('/a/vex', { ...read(), headers: { authorization: `Bearer ${token}` } });
    expect(await Promise.all((await Promise.all([named('ada'), named('ben')])).map((answer) => answer.json()))).toEqual(['ada', 'ben']);
  });

  it('another shell, a request from outside, and whatever is not a read that can be followed ask for themselves', async () => {
    const { made, asked, answerAll, wire } = server();
    const shell = wire('t');
    const all = [shell('/a/vex', read()), wire('t')('/a/vex', read()), shell('/a/vex', { method: 'POST', body: '{}' }), shell('/who'), made.request('/a/vex', { method: 'POST', headers: { authorization: 'Bearer t' } })];
    await vi.waitFor(() => expect(asked).toHaveLength(5));
    answerAll('ada');
    await Promise.all(all);
  });
});

describe('the server’s own wire — a vex read', () => {
  it('is handed back as its result, without the envelope vex answers in', async () => {
    const { wire } = serverSaying();
    const answered = await wire('t')('/api/vex?live=1', { method: 'POST', body: '{}' });
    expect(answered).toMatchObject({ ok: true, status: 200 });
    expect(await answered.json()).toEqual([{ id: 1 }]);
    expect(await answered.text()).toBe('[{"id":1}]');
  });

  it('made for a caller that can say when to stop, it can be followed; made for one that cannot, it is answered once', async () => {
    const { wire, followed } = serverSaying();
    const call = new AbortController();
    const reactive = await wire('t')('/api/vex', { method: 'POST', body: '{}', signal: call.signal });
    expect(typeof reactive.onChange).toBe('function');
    expect(followed[0]?.signal.aborted).toBe(false);
    reactive.onChange?.(() => undefined);
    call.abort();
    expect(followed[0]?.signal.aborted).toBe(true);

    const once = await wire('t')('/api/vex', { method: 'POST', body: '{}' });
    expect(once.onChange).toBeUndefined();
    expect(followed[1]).toBeUndefined();
  });

  it('that was refused is handed back as it was answered, and nothing follows it', async () => {
    const { wire, followed } = serverSaying();
    const refused = await wire('t')('/api/refused/vex', { method: 'POST', body: '{}', signal: new AbortController().signal });
    expect(refused).toMatchObject({ ok: false, status: 403 });
    expect(await refused.json()).toEqual({ error: 'forbidden', message: 'Not yours to read.' });
    expect(refused.onChange).toBeUndefined();
    expect(followed[0]?.signal.aborted).toBe(true);
  });
});
