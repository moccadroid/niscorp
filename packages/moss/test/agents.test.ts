import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { isInside } from '../src/agents/clients';
import type { Agents } from '../src/agents';
import { mintDevToken } from '../src';
import type { MossServer } from '../src';
import { BACK, CLAUDE, caller, functionsOf, numberOf, post, world } from './agents-world';
import type { Call, World } from './agents-world';

describe('an agent of a person', () => {
  it('fills in an editor and saves through it, as a person does', async () => {
    const { server, agents } = await world();
    const call = caller(server, (await agents.connect({ person: 'ada', name: 'Claude' })).key);
    const shown = (await call('open', { editor: 'plan.edit' })).text;
    expect(shown).toContain('— main: plan.edit');
    expect(shown).not.toContain('tone=');
    expect(shown).toContain('"Price (€)" = ""');
    expect(shown).toMatch(/Select "Kind" = "open" choices: "open" Open classes \| "all" Everything/);
    expect(shown).toMatch(/Button "Save" \(off\)/);
    const filled = await call('fill', { values: [{ control: numberOf(shown, 'Name'), value: 'Basic' }, { control: numberOf(shown, 'Price (€)'), value: 120 }, { control: numberOf(shown, 'Kind'), value: 'Everything' }] });
    expect(filled.text).toContain('"Price (€)" = "120"');
    expect(filled.text).toContain('"Kind" = "all"');
    expect((await call('press', { control: numberOf(filled.text, 'Save') })).text).toMatch(/^What the press ran — save: done\.\nScreen \w+\nNothing is open\.$/);
    expect(JSON.parse((await call('read', { read: 'plans/all' })).text)).toEqual([{ id: 1, name: 'Basic', price: '120' }]);
  });

  it('is refused what the screen would not let a person do', async () => {
    const { server, agents } = await world();
    const call = caller(server, (await agents.connect({ person: 'ada', name: 'Claude' })).key);
    const shown = (await call('open', { editor: 'plan.edit' })).text;
    expect(await call('press', { control: numberOf(shown, 'Save') })).toMatchObject({ text: expect.stringContaining('is off') });
    const refused = (await call('fill', { values: [{ control: numberOf(shown, 'Name'), value: 'Far too long a name' }, { control: numberOf(shown, 'Kind'), value: 'none' }, { control: numberOf(shown, 'Shown'), value: 'yes' }, { control: 99, value: 'x' }] })).text;
    expect(refused).toContain('takes at most 10 characters');
    expect(refused).toContain('takes one of its choices');
    expect(refused).toContain('is true or false');
    expect(refused).toContain('no control [99]');
    expect(refused).toContain('"Name" = ""');
  });

  it('has the roles it is given and not the person’s: another editor, read or write is not there', async () => {
    const { server, agents } = await world();
    const { key } = await agents.connect({ person: 'ada', name: 'Claude' });
    const call = caller(server, key);
    const editors = (await call('list_editors')).text;
    expect(editors).toContain('plan.edit — Edit plan');
    expect(editors).not.toContain('staff.pay');
    expect((await call('open', { editor: 'staff.pay' })).failed).toBe(true);
    expect((await call('open', { editor: 'plan.edit', input: { price: '1' } })).text).toContain('is not opened with price');
    const reads = (await call('list_reads')).text;
    expect(reads).toContain('plans/all');
    expect(reads).not.toContain('secrets/all');
    expect(reads).not.toContain('plans/add');
    expect((await call('read', { read: 'secrets/all' })).failed).toBe(true);
    expect((await call('read', { read: 'plans/add', context: { name: 'x', price: '1', kind: 'all' } })).failed).toBe(true);
  });

  it('asks only the reads the app names, which are ones it serves', async () => {
    const { server, agents } = await world({ reads: [] });
    const call = caller(server, (await agents.connect({ person: 'ada', name: 'Claude' })).key);
    expect((await call('list_reads')).text).toBe('No read matches.');
    expect((await call('read', { read: 'plans/all' })).failed).toBe(true);
    await expect(world({ reads: ['plans/gone'] })).rejects.toThrow('does not serve: plans/gone');
  });

  it('is on no roster of who has the app open', async () => {
    const { server, agents } = await world();
    await server.shells?.session('t', 'ada');
    await caller(server, (await agents.connect({ person: 'ada', name: 'Claude' })).key)('screen');
    expect(server.shells?.list().map((shell) => shell.principal)).toEqual(['ada']);
  });

  it('its key opens the agents’ address alone: no route replays a write for it', async () => {
    const { server, agents } = await world();
    const { key } = await agents.connect({ person: 'ada', name: 'Claude' });
    expect((await post(server, key, { fingerprint: 'plans/add', context: { name: 'x', price: '1', kind: 'all' } }, {}, '/api/vex')).status).toBe(401);
    expect((await server.request('/catalog', { headers: { authorization: `Bearer ${key}` } })).status).toBe(401);
  });

  it('a function is told the person, and their own shell is another', async () => {
    const { server, agents, kept } = await world();
    const person = await server.shells?.session('t', 'ada');
    const call = caller(server, (await agents.connect({ person: 'ada', name: 'Claude' })).key);
    const shown = (await call('open', { editor: 'note.edit' })).text;
    const filled = (await call('fill', { values: [{ control: numberOf(shown, 'Words'), value: 'hello' }] })).text;
    await call('press', { control: numberOf(filled, 'Keep') });
    expect(kept).toEqual([{ principal: 'ada', words: 'hello' }]);
    expect(person?.shell.getState().canvases['main']?.stack).toEqual([]);
  });

  it('says when it was last used, written once in five minutes, and ends with the person’s role and when it is revoked', async () => {
    const { server, agents, people, pool, asked } = await world();
    const { id, key } = await agents.connect({ person: 'ada', name: 'Claude' });
    const other = await agents.connect({ person: 'ada', name: 'Other' });
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    const usedAt = async (of: string): Promise<string | null | undefined> => (await agents.list('ada')).find((one) => one.id === of)?.lastUsedAt;
    const usedAgo = async (minutes: number): Promise<string | null | undefined> => {
      await pool.query(`UPDATE moss_agent_connections SET last_used_at = now() - interval '${String(minutes)} minutes' WHERE id = '${id}'`);
      return usedAt(id);
    };
    const writes = async (): Promise<number> => {
      asked.length = 0;
      expect((await post(server, key, list)).status).toBe(200);
      return asked.filter((sql) => /^\s*(with|update)\b/i.test(sql)).length;
    };
    const began = Date.now();
    expect(await writes()).toBe(1);
    const first = await usedAt(id);
    expect(Date.parse(first ?? '')).toBeGreaterThanOrEqual(began);
    expect([await writes(), await usedAt(id)]).toEqual([0, first]);
    const recent = await usedAgo(4);
    expect([await writes(), await usedAt(id)]).toEqual([0, recent]);
    await usedAgo(6);
    expect(await writes()).toBe(1);
    expect(Date.parse((await usedAt(id)) ?? '')).toBeGreaterThanOrEqual(Date.parse(first ?? ''));
    expect(await usedAt(other.id)).toBeNull();
    people['ada'] = ['member'];
    server.invalidateIdentity('ada');
    expect((await post(server, key, list)).status).toBe(403);
    people['ada'] = ['owner'];
    server.invalidateIdentity('ada');
    expect((await post(server, key, list)).status).toBe(200);
    expect(await agents.list('ada')).toContainEqual(expect.objectContaining({ id, name: 'Claude' }));
    await agents.revoke(id);
    expect((await Promise.all([other.key, key, other.key].map((one) => post(server, one, list)))).map(({ status }) => status)).toEqual([200, 401, 200]);
    // A refresh that was on its way can leave a token behind the end of its connection.
    const keyOf = async (connection: string, late: string): Promise<string> => {
      await pool.query(`INSERT INTO moss_agent_tokens (hash, connection, kind) VALUES ('${createHash('sha256').update(late).digest('hex')}', '${connection}', 'key')`);
      return late;
    };
    expect((await post(server, await keyOf(other.id, `ag_${'o'.repeat(40)}`), list)).status).toBe(200);
    expect((await post(server, await keyOf(id, `ag_${'r'.repeat(40)}`), list)).status).toBe(401);
  });

  it('nobody else gets in: a member’s agent, a person’s own sign-in, no key, another origin', async () => {
    const { server, agents } = await world();
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    expect((await post(server, (await agents.connect({ person: 'bob', name: 'Claude' })).key, list)).status).toBe(403);
    expect((await post(server, mintDevToken('ada'), list)).status).toBe(401);
    expect((await post(server, undefined, list)).status).toBe(401);
    const { key } = await agents.connect({ person: 'ada', name: 'Claude' });
    expect((await post(server, key, list, { origin: 'https://evil.test' })).status).toBe(403);
    await expect(agents.connect({ person: 'ada', name: 'Claude', key: 'short' })).rejects.toThrow('begins with "ag_"');
  });
});

const madePlan = async (server: MossServer, key: string): Promise<Call> => {
  const call = caller(server, key);
  const shown = (await call('open', { editor: 'plan.edit' })).text;
  const filled = await call('fill', { values: [{ control: numberOf(shown, 'Name'), value: 'Basic' }, { control: numberOf(shown, 'Price (€)'), value: '100' }] });
  await call('press', { control: numberOf(filled.text, 'Save') });
  return call;
};
const priced = async (call: Call, price: string): Promise<void> => {
  const shown = (await call('open', { editor: 'plan.change', input: { plan: '1' } })).text;
  const filled = (await call('fill', { values: [{ control: numberOf(shown, 'Price'), value: price }] })).text;
  await call('press', { control: numberOf(filled, 'Save') });
};
const prices = async (call: Call): Promise<unknown> => JSON.parse((await call('read', { read: 'plans/all' })).text);
const Listed = z.array(z.object({ id: z.string(), agent: z.string(), isNew: z.boolean(), undone: z.boolean(), stays: z.string().nullable(), undoes: z.string().nullable(), fields: z.array(z.object({ label: z.string(), before: z.unknown(), after: z.unknown() })) }));

describe('what an agent changed', () => {
  it('is kept with what it was before, and undone through the same editor', async () => {
    const { server, agents } = await world();
    const { key } = await agents.connect({ person: 'ada', name: 'Claude' });
    const call = await madePlan(server, key);
    await priced(call, '150');
    const ada = functionsOf(agents, 'ada');
    const [change, made] = Listed.parse(await ada('agents.changes'));
    expect(change).toMatchObject({ agent: 'Claude', isNew: false, stays: null, fields: [{ label: 'Price', before: '100', after: '150' }] });
    expect(made).toMatchObject({ isNew: true, stays: null });
    const shown = (await call('open', { editor: 'plan.edit' })).text;
    await call('press', { control: numberOf((await call('fill', { values: [{ control: numberOf(shown, 'Name'), value: 'X' }, { control: numberOf(shown, 'Kind'), value: 'all' }] })).text, 'Save') });
    expect(Listed.parse(await ada('agents.changes'))[0]?.fields).toContainEqual({ label: 'Kind', before: 'Open classes', after: 'Everything' });
    await call('undo', { change: Listed.parse(await ada('agents.changes'))[0]?.id });
    expect((await call('changes')).text).toContain('Change plan “Basic” — Price: "100" → "150" (can be undone)');
    await ada('agents.undo', { change: change?.id });
    expect(await prices(call)).toMatchObject([{ name: 'Basic', price: '100' }]);
    const after = Listed.parse(await ada('agents.changes'));
    expect(after[0]).toMatchObject({ agent: '', undoes: change?.id, fields: [{ label: 'Price', before: '150', after: '100' }] });
    expect(after.find(({ id }) => id === change?.id)).toMatchObject({ undone: true });
    await expect(ada('agents.undo', { change: change?.id })).rejects.toThrow('undone already');
  });

  it('a new thing is taken away again, by the agent too', async () => {
    const { server, agents } = await world();
    const call = await madePlan(server, (await agents.connect({ person: 'ada', name: 'Claude' })).key);
    const [made] = Listed.parse(await functionsOf(agents, 'ada')('agents.changes'));
    expect((await call('undo', { change: made?.id })).text).toMatch(/^Undone: /);
    expect(await prices(call)).toEqual([]);
  });

  it('is not undone over what was changed since, nor by anybody else, and outlives the connection', async () => {
    const { server, agents, people } = await world();
    const { id, key } = await agents.connect({ person: 'ada', name: 'Claude' });
    const call = await madePlan(server, key);
    await priced(call, '150');
    await priced(call, '200');
    people['eve'] = ['owner'];
    const ada = functionsOf(agents, 'ada');
    const [latest, earlier] = Listed.parse(await ada('agents.changes'));
    await expect(ada('agents.undo', { change: earlier?.id })).rejects.toThrow('"Price" is "200" there now, and not "150" as it was left');
    await expect(functionsOf(agents, 'eve')('agents.undo', { change: latest?.id })).rejects.toThrow('no such change');
    await agents.revoke(id);
    await ada('agents.undo', { change: latest?.id });
    expect(Listed.parse(await ada('agents.changes'))[0]).toMatchObject({ fields: [{ after: '150' }] });
    await agents.forget('ada');
    expect(await ada('agents.changes')).toEqual([]);
  });

  it('a button that leads nowhere for it says so, and a picture on the screen can be looked at', async () => {
    const { server, agents } = await world();
    const call = await madePlan(server, (await agents.connect({ person: 'ada', name: 'Claude' })).key);
    const shown = (await call('open', { editor: 'plan.change', input: { plan: '1' } })).text;
    const pressed = await call('press', { control: numberOf(shown, 'Everybody’s pay') });
    expect(pressed.text).toContain('it opens staff.pay, which your connection is not given');
    const { key } = await agents.connect({ person: 'ada', name: 'Second' });
    const Looked = z.object({ result: z.object({ content: z.array(z.looseObject({ type: z.string(), text: z.string().optional(), data: z.string().optional() })) }) });
    const look = async (token: string, pictures: string[]) => Looked.parse(await (await post(server, token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'look', arguments: { pictures } } })).json()).result.content;
    expect(await look(key, ['/pictures/one'])).toMatchObject([{ text: expect.stringContaining('no such picture') }]);
    await caller(server, key)('open', { editor: 'plan.change', input: { plan: '1' } });
    expect(await look(key, ['/pictures/one', '/pictures/two'])).toMatchObject([{ type: 'text' }, { type: 'image', data: 'AQID', mimeType: 'image/png' }, { text: expect.stringContaining('no such picture') }]);
  });
});

const VERIFIER = 'v'.repeat(50);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const get = (server: MossServer, path: string): Promise<Response> => Promise.resolve(server.request(path));
const form = (server: MossServer, path: string, fields: Record<string, string>): Promise<Response> =>
  Promise.resolve(server.request(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() }));
const asked = (over: Record<string, string> = {}): string =>
  `/api/agents/authorize?${new URLSearchParams({ response_type: 'code', client_id: CLAUDE, redirect_uri: BACK, code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 's 1', resource: 'https://plans.test/api/agents/mcp', ...over }).toString()}`;
const requestOf = async (server: MossServer, over?: Record<string, string>): Promise<string> => (await get(server, asked(over))).headers.get('location')?.split('/connect/')[1] ?? '';
const To = z.object({ to: z.url() });
const codeOf = async ({ server, agents }: World, over?: Record<string, string>): Promise<string> =>
  new URL(To.parse(await functionsOf(agents, 'ada')('agents.allow', { request: await requestOf(server, over) })).to).searchParams.get('code') ?? '';
const Tokens = z.object({ access_token: z.string(), refresh_token: z.string(), expires_in: z.number() });
const redeem = (server: MossServer, code: string, over: Record<string, string> = {}): Promise<Response> =>
  form(server, '/api/agents/token', { grant_type: 'authorization_code', code, client_id: CLAUDE, redirect_uri: BACK, code_verifier: VERIFIER, ...over });
const refresh = (server: MossServer, token: string, client = CLAUDE): Promise<Response> => form(server, '/api/agents/token', { grant_type: 'refresh_token', refresh_token: token, client_id: client });
const LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

describe('signing in', () => {
  it('a client finds its way from a refusal to a connection the person allowed, and ends it', async () => {
    const here = await world();
    const { server, agents } = here;
    const refused = (await post(server, undefined, LIST)).headers.get('www-authenticate') ?? '';
    const about = /resource_metadata="https:\/\/plans\.test([^"]+)"/.exec(refused)?.[1] ?? '';
    const { authorization_servers: servers } = z.object({ authorization_servers: z.array(z.string()) }).parse(await (await get(server, about)).json());
    expect(servers).toEqual(['https://plans.test/api/agents']);
    for (const path of ['/.well-known/oauth-authorization-server/api/agents', '/api/agents/.well-known/openid-configuration']) {
      expect(await (await get(server, path)).json()).toMatchObject({ issuer: servers[0], client_id_metadata_document_supported: true, code_challenge_methods_supported: ['S256'] });
    }
    const ada = functionsOf(agents, 'ada');
    const request = await requestOf(server);
    expect(await ada('agents.request', { request })).toEqual({ name: 'Claude', host: 'claude.test', goesTo: 'claude.test', local: false });
    const back = new URL(To.parse(await ada('agents.allow', { request })).to);
    expect([back.origin + back.pathname, back.searchParams.get('state'), back.searchParams.get('iss')]).toEqual([BACK, 's 1', servers[0]]);
    const tokens = Tokens.parse(await (await redeem(server, back.searchParams.get('code') ?? '')).json());
    expect((await post(server, tokens.access_token, LIST)).status).toBe(200);
    const [connected] = await agents.list('ada');
    expect(connected).toMatchObject({ name: 'Claude', host: 'claude.test' });
    expect(await functionsOf(agents, 'bob')('agents.disconnect', { connection: connected?.id })).toEqual({ ended: false });
    expect(await ada('agents.disconnect', { connection: connected?.id })).toEqual({ ended: true });
    const ended = await post(server, tokens.access_token, LIST);
    expect([ended.status, ended.headers.get('www-authenticate')]).toEqual([401, expect.stringContaining('resource_metadata=')]);
    expect((await refresh(server, tokens.refresh_token)).status).toBe(400);
  });

  it('has what its person lets it besides, from when they say so until they say otherwise', async () => {
    const { server, agents } = await world();
    const ada = functionsOf(agents, 'ada');
    const secret = async (key: string): Promise<boolean> => (await caller(server, key)('list_reads')).text.includes('secrets/all');
    const connected = async (over: Record<string, unknown>): Promise<string> => {
      const { to } = To.parse(await ada('agents.allow', { request: await requestOf(server), ...over }));
      return Tokens.parse(await (await redeem(server, new URL(to).searchParams.get('code') ?? '')).json()).access_token;
    };
    expect(await secret(await connected({}))).toBe(false);
    const key = await connected({ options: ['secrets'] });
    expect(await secret(key)).toBe(true);
    const plain = await connected({});
    expect(await Promise.all([plain, key, plain, key, key, plain].map(secret))).toEqual([false, true, false, true, true, false]);
    const id = (await agents.list('ada')).find(({ options }) => options.includes('secrets'))?.id;
    expect(await functionsOf(agents, 'bob')('agents.options', { connection: id, options: [] })).toEqual({ set: false });
    expect(await secret(key)).toBe(true);
    expect(await ada('agents.options', { connection: id, options: [] })).toEqual({ set: true });
    expect(await secret(key)).toBe(false);
    expect((await caller(server, key)('read', { read: 'secrets/all' })).failed).toBe(true);
    await expect(connected({ options: ['everything'] })).rejects.toThrow('has no everything');
  });

  it('a code is used once, by who asked for it, with what they asked with', async () => {
    const here = await world();
    const { server } = here;
    const wrongs: Record<string, string>[] = [{ code_verifier: 'w'.repeat(50) }, { redirect_uri: 'https://claude.test/other' }, { client_id: 'https://other.test/client' }];
    for (const wrong of wrongs) {
      expect(await (await redeem(server, await codeOf(here), wrong)).json()).toMatchObject({ error: 'invalid_grant' });
    }
    const code = await codeOf(here);
    expect((await redeem(server, code)).status).toBe(200);
    expect((await redeem(server, code)).status).toBe(400);
    const late = await codeOf(here);
    await here.pool.query("UPDATE moss_agent_codes SET expires_at = now() - interval '1 second'");
    expect((await redeem(server, late)).status).toBe(400);
  });

  it('a refresh token is replaced each time; used again long after, it ends the connection', async () => {
    const here = await world();
    const { server, agents, pool } = here;
    const first = Tokens.parse(await (await redeem(server, await codeOf(here))).json());
    expect((await refresh(server, first.refresh_token, 'https://other.test/client')).status).toBe(400);
    const second = Tokens.parse(await (await refresh(server, first.refresh_token)).json());
    expect((await refresh(server, first.refresh_token)).status).toBe(200);
    expect((await post(server, second.access_token, LIST)).status).toBe(200);
    expect((await post(server, second.refresh_token, LIST)).status).toBe(401);
    await pool.query("UPDATE moss_agent_tokens SET replaced_at = replaced_at - interval '5 minutes' WHERE replaced_at IS NOT NULL");
    expect((await refresh(server, first.refresh_token)).status).toBe(400);
    expect((await post(server, second.access_token, LIST)).status).toBe(401);
    expect(await agents.list('ada')).toEqual([]);
  });

  it('an access token runs out, and no secret is kept', async () => {
    const here = await world();
    const { server, pool } = here;
    const tokens = Tokens.parse(await (await redeem(server, await codeOf(here))).json());
    const kept = JSON.stringify([(await pool.query('SELECT * FROM moss_agent_tokens')).rows, (await pool.query('SELECT * FROM moss_agent_connections')).rows]);
    expect(kept.includes(tokens.access_token) || kept.includes(tokens.refresh_token)).toBe(false);
    await pool.query("UPDATE moss_agent_tokens SET expires_at = now() - interval '1 second' WHERE kind = 'access'");
    expect((await post(server, tokens.access_token, LIST)).status).toBe(401);
    expect((await refresh(server, tokens.refresh_token)).status).toBe(200);
  });

  it('a client that is not who it says, or asks to be answered elsewhere, is refused before anything is allowed', async () => {
    const { server, agents } = await world();
    const ada = functionsOf(agents, 'ada');
    const refusal = async (over: Record<string, string>): Promise<string> => ada('agents.allow', { request: await requestOf(server, over) }).then(() => 'allowed', String);
    expect(await refusal({ redirect_uri: 'https://evil.test/callback' })).toContain('not its own');
    expect(await refusal({ client_id: 'https://other.test/client', redirect_uri: 'https://other.test/callback' })).toContain('not about it');
    expect(await refusal({ client_id: 'https://gone.test/client' })).toContain('could not be read');
    expect(await refusal({ client_id: 'https://127.0.0.1/client' })).toContain('checked');
    expect(await refusal({ client_id: 'http://claude.test/client' })).toContain('checked');
    expect((await get(server, asked({ code_challenge_method: 'plain' }))).status).toBe(400);
    expect(await refusal({ resource: 'https://elsewhere.test/mcp' })).toContain('not whole');
    expect(await refusal({ redirect_uri: 'http://localhost:51234/callback' })).toBe('allowed');
    expect(await refusal({ redirect_uri: 'http://localhost:51234/other' })).toContain('not its own');
  });

  it('a client that registers is known by what it said, and only by addresses that can be answered', async () => {
    const here = await world();
    const { server, agents } = here;
    const register = (body: unknown): Promise<Response> => Promise.resolve(server.request('/api/agents/register', { method: 'POST', body: JSON.stringify(body) }));
    const { client_id: id } = z.object({ client_id: z.string() }).parse(await (await register({ client_name: 'Codex', redirect_uris: ['http://127.0.0.1:1455/callback'] })).json());
    const over = { client_id: id, redirect_uri: 'http://127.0.0.1:9000/callback' };
    expect(await functionsOf(agents, 'ada')('agents.request', { request: await requestOf(server, over) })).toEqual({ name: 'Codex', host: '', goesTo: '127.0.0.1:9000', local: true });
    expect((await redeem(server, await codeOf(here, over), over)).status).toBe(200);
    const app = { client_name: 'Claude', redirect_uris: ['claude://claude.ai/mcp-auth-callback/sdk'] };
    const { client_id: appId } = z.object({ client_id: z.string() }).parse(await (await register(app)).json());
    const toApp = { client_id: appId, redirect_uri: 'claude://claude.ai/mcp-auth-callback/sdk' };
    const request = await requestOf(server, toApp);
    expect(await functionsOf(agents, 'ada')('agents.request', { request })).toMatchObject({ goesTo: 'an app on this device (claude://)' });
    expect(To.parse(await functionsOf(agents, 'ada')('agents.allow', { request })).to).toMatch(/^claude:\/\/claude\.ai\/mcp-auth-callback\/sdk\?code=agc_/);
    expect((await redeem(server, await codeOf(here, toApp), toApp)).status).toBe(200);
    for (const bad of ['javascript:alert(1)', 'javascript://x/%0aalert(1)', 'data://text/html,x', 'file://host/x', 'search-ms://x/y', 'ssh://host/x', 'itms-services://x/y', 'vbscript://x/y']) {
      expect([bad, (await register({ client_name: 'Bad', redirect_uris: [bad] })).status]).toEqual([bad, 400]);
    }
    expect((await register({ client_name: 'Bad', redirect_uris: ['http://plain.test/callback'] })).status).toBe(400);
  });

  it('only the person themselves allows one: not somebody who may have none, nobody signed in, nor an agent of theirs', async () => {
    const here = await world();
    const { server, agents, people } = here;
    const request = await requestOf(server);
    await expect(functionsOf(agents, 'bob')('agents.allow', { request })).rejects.toThrow('may not connect');
    await expect(functionsOf(agents, null)('agents.allow', { request })).rejects.toThrow('Sign in first');
    await expect(functionsOf(agents, 'ada', 'agent:one')('agents.allow', { request })).rejects.toThrow('Only the person themselves');
    const refused = new URL(To.parse(await functionsOf(agents, 'ada')('agents.refuse', { request })).to);
    expect([refused.searchParams.get('error'), refused.searchParams.get('code')]).toEqual(['access_denied', null]);
    const code = await codeOf(here);
    people['ada'] = ['member'];
    server.invalidateIdentity('ada');
    expect((await redeem(server, code)).status).toBe(400);
  });

  it('an address inside the network is known as one', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '2002:7f00:1::1', '64:ff9b:1::1', '::7f00:1', '192.0.2.1']) expect([address, isInside(address)]).toEqual([address, true]);
    for (const address of ['1.1.1.1', '160.79.104.10', '2606:4700::1111']) expect([address, isInside(address)]).toEqual([address, false]);
  });
});

describe('the protocol', () => {
  const connected = async (): Promise<{ send: (body: unknown, headers?: Record<string, string>) => Promise<Response>; asked: string[] }> => {
    const { server, agents, asked } = await world({ about: 'A studio.' });
    const { key } = await agents.connect({ person: 'ada', name: 'Claude' });
    return { send: (body, headers) => post(server, key, body, headers), asked };
  };
  const setup = async () => (await connected()).send;

  it('speaks to a client with a handshake, and asks the database once who it is', async () => {
    const { send, asked } = await connected();
    const hello = await (await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } } })).json();
    expect(hello).toMatchObject({ id: 1, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'Plans' }, instructions: expect.stringContaining('A studio.') } });
    const told = await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect([told.status, await told.text()]).toEqual([202, '']);
    const listed = z.object({ result: z.object({ tools: z.array(z.object({ name: z.string(), annotations: z.object({ readOnlyHint: z.boolean() }) })) }) }).parse(await (await send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json());
    expect(listed.result.tools.filter((tool) => !tool.annotations.readOnlyHint).map((tool) => tool.name)).toEqual(['fill', 'press', 'undo']);

    const costs = async (method: string, params: Record<string, unknown> = {}): Promise<number> => {
      asked.length = 0;
      expect(await (await send({ jsonrpc: '2.0', id: 3, method, params })).json()).toHaveProperty('result');
      return asked.length;
    };
    const tool = (name: string): Promise<number> => costs('tools/call', { name, arguments: {} });
    // What a tool does is done as who the agent is then, not as it was when the request came: that is asked again.
    expect({
      initialize: await costs('initialize', { protocolVersion: '2025-06-18' }),
      list: await costs('tools/list'),
      list_editors: await tool('list_editors'),
      list_reads: await tool('list_reads'),
      screen: await tool('screen'),
      'screen again': await tool('screen'),
    }).toEqual({ initialize: 1, list: 1, list_editors: 2, list_reads: 3, screen: 3, 'screen again': 2 });
  });

  it('speaks to a client without one, which says its version on each request', async () => {
    const send = await setup();
    const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    const headers = { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' };
    expect(await (await send({ jsonrpc: '2.0', id: 'a', method: 'tools/list', params: { _meta } }, headers)).json()).toMatchObject({ id: 'a', result: { resultType: 'complete', cacheScope: 'private' } });
    expect(await (await send({ jsonrpc: '2.0', id: 'b', method: 'server/discover', params: { _meta } }, { ...headers, 'mcp-method': 'server/discover' })).json()).toMatchObject({ result: { supportedVersions: expect.arrayContaining(['2026-07-28', '2025-11-25']) } });
    expect(await (await send({ jsonrpc: '2.0', id: 'c', method: 'tools/list', params: { _meta } })).json()).toMatchObject({ error: { code: -32020 } });
    const old = await send({ jsonrpc: '2.0', id: 'd', method: 'tools/list', params: { _meta: { ..._meta, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } } });
    expect([old.status, await old.json()]).toMatchObject([400, { error: { code: -32022, data: { requested: '1900-01-01' } } }]);
  });

  it('says what is wrong with a request', async () => {
    const send = await setup();
    expect(await (await send({ hello: 1 })).json()).toMatchObject({ error: { code: -32600 } });
    expect(await (await send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope' } })).json()).toMatchObject({ error: { code: -32602 } });
    expect(await (await send({ jsonrpc: '2.0', id: 1, method: 'resources/list' })).json()).toMatchObject({ error: { code: -32601 } });
    expect(await (await send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'open', arguments: { editor: 1 } } })).json()).toMatchObject({ result: { isError: true } });
  });
});
