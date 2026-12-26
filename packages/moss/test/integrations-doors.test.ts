import { describe, it, expect, vi, afterEach } from 'vitest';
import { Hono } from 'hono';
import { z } from 'zod';
import { createGrammarUpgrader } from '../src/data/engine';
import type { FeatureEnv, Replay } from '../src/feature';
import { BundleSchema } from '../src/integrations/intake';
import { createForwarder } from '../src/integrations/forward';
import { operatorRoutes } from '../src/integrations/operator';
import type { OperatorDeps } from '../src/integrations/operator';
import { proxyRoutes } from '../src/integrations/forward';
import { reachOf } from '../src/integrations/reach';

type Row = Record<string, unknown>;
const json = { 'content-type': 'application/json' };

const serviceAnswering = (answer: (url: string) => Response = () => new Response('<html>the page</html>', { status: 200, headers: { 'content-type': 'text/html' } })) => {
  const asked: { url: string; method: string }[] = [];
  const fetchIt = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    asked.push({ url: request.url, method: request.method });
    return answer(request.url);
  };
  return { asked, fetch: fetchIt };
};

describe('the operator’s routes', () => {
  const roster = { id: 'ext.desk.belts.roster' };
  const bundle = { integration: 'belts', actions: { [roster.id]: roster } };
  const real = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = real;
  });

  const routes = async (over: Partial<OperatorDeps> & { registration?: Row; found?: Row; service?: (url: string) => Response } = {}) => {
    const replayed: { fingerprint: string; context: Record<string, unknown> }[] = [];
    const reloads = { count: 0 };
    const service = serviceAnswering(over.service ?? (() => new Response(JSON.stringify(bundle), { status: 200, headers: json })));
    globalThis.fetch = service.fetch;
    const replay: Replay = async (fingerprint, context) => {
      replayed.push({ fingerprint, context });
      if (fingerprint === 'integrations/registration') return over.registration === undefined ? [] : [over.registration];
      if (fingerprint === 'integrations/find') return over.found === undefined ? [] : [over.found];
      return [];
    };
    const operator = operatorRoutes({
      replay,
      extension: undefined,
      grammars: await createGrammarUpgrader({}),
      fingerprints: async () => [],
      layoutMisfits: () => [],
      endlessChains: () => [],
      actions: () => ({}),
      refusalOf: () => undefined,
      reload: async () => void (reloads.count += 1),
      timeoutMs: 30_000,
      ...over,
    });
    const register = (): Promise<Response> => Promise.resolve(operator.request('/integrations', { method: 'POST', headers: json, body: JSON.stringify({ id: 'belts', url: 'https://belts.example' }) }));
    const written = (): string[] => replayed.map((entry) => entry.fingerprint).filter((fingerprint) => fingerprint !== 'integrations/registration' && fingerprint !== 'integrations/find');
    return { operator, register, replayed, written, reloads, asked: service.asked };
  };

  it('a service that answers its bundle’s address with an error has not answered with a bundle, whatever the body says', async () => {
    const { register, written } = await routes({ service: () => new Response(JSON.stringify(bundle), { status: 500, headers: json }) });
    const answered = await register();
    expect(answered.status).toBe(502);
    expect(await answered.json()).toEqual({ message: 'The integration did not answer with a bundle.' });
    expect(written()).toEqual(['integrations/record-failed-import']);
  });

  it('an import that is refused is kept as what the operator sees of it: the address tried, and why', async () => {
    const { register, replayed } = await routes({ service: () => new Response('not a bundle at all', { status: 200 }) });
    expect((await register()).status).toBe(502);
    expect(replayed.filter((entry) => entry.fingerprint === 'integrations/record-failed-import').map((entry) => entry.context)).toEqual([
      { id: 'belts', url: 'https://belts.example', last_error: 'the service did not answer with a bundle' },
    ]);
  });

  it('a new import of an approved integration that the app would not serve is refused before anything is written', async () => {
    const REFUSAL = 'Refresh refused — charter incoherent over the new artifacts:\n  no role grants "ext.desk.belts.roster"';
    const { register, written, reloads } = await routes({ registration: { status: 'approved', key_hash: 'a-key-hash' }, refusalOf: (actions) => (roster.id in actions ? REFUSAL : undefined) });
    const answered = await register();
    expect(answered.status).toBe(422);
    expect(await answered.json()).toEqual({ message: 'Refused — the app would not serve this.', reasons: [`Error: ${REFUSAL}`] });
    expect(written()).toEqual([]);
    expect(reloads.count).toBe(0);
  });

  it('…and one that is still pending lands unverified: nothing of it is served until it is approved', async () => {
    const { register, written } = await routes({ registration: { status: 'pending', key_hash: 'a-key-hash' }, refusalOf: () => 'the app would not serve this' });
    const answered = await register();
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ id: 'belts', status: 'pending', actions: 1 });
    expect(written()).toEqual(['integrations/write-bundle']);
  });

  it('removing an integration takes its actions out of what the app serves, there and then', async () => {
    const { operator, written, reloads } = await routes();
    const answered = await operator.request('/integrations/belts', { method: 'DELETE' });
    expect(await answered.json()).toEqual({ id: 'belts', removed: true });
    expect(written()).toEqual(['integrations/remove']);
    expect(reloads.count).toBe(1);
  });

  describe('the probe', () => {
    const found = { url: 'https://belts.example/', status: 'approved', reach: { '/integrations/belts/roster': [roster.id] } };
    const probe = (operator: Hono<FeatureEnv>, path?: string): Promise<Response> =>
      Promise.resolve(operator.request('/integrations/belts/probe', { method: 'POST', headers: json, body: JSON.stringify(path === undefined ? {} : { path }) }));

    it('fetches the bundle, or a path the integration declared, and no other path of its service', async () => {
      const { operator, asked } = await routes({ found, service: () => new Response('ok', { status: 200 }) });
      expect(await (await probe(operator)).json()).toMatchObject({ status: 200, body: 'ok' });
      expect(await (await probe(operator, 'roster')).json()).toMatchObject({ status: 200 });
      const undeclared = await probe(operator, 'internal/admin');
      expect(undeclared.status).toBe(404);
      expect(await undeclared.json()).toEqual({ message: 'That path is not one this integration declared.' });
      expect(asked.map((call) => call.url)).toEqual(['https://belts.example/bundle', 'https://belts.example/roster']);
    });

    it('answers the first 2,000 characters of what the service said, however much it said', async () => {
      const { operator } = await routes({ found, service: () => new Response('x'.repeat(5_000), { status: 200 }) });
      const answered = z.object({ body: z.string() }).parse(await (await probe(operator)).json());
      expect(answered.body).toHaveLength(2_000);
    });
  });
});

describe('the proxy — a declared path is for whoever is granted the action that declared it', () => {
  const found = { url: 'https://belts.example', status: 'approved', reach: { '/integrations/belts/roster': ['ext.member.belts.card'], '/integrations/belts/payouts': ['ext.desk.belts.payouts'] } };
  const door = (granted: readonly string[]) => {
    const service = serviceAnswering(() => new Response('{"rows":[]}', { status: 200, headers: json }));
    const proxied = proxyRoutes({
      maxRequestBytes: 1024,
      grantedActionIds: () => [...granted],
      forward: createForwarder({
        find: async (id) => (id === 'belts' ? found : undefined),
        resolveIdentity: async () => ({ roles: ['member'], installed: undefined }),
        scopeOf: async () => ({}),
        mint: () => 'an-assertion',
        timeoutMs: 30_000,
        fetch: service.fetch,
      }),
    });
    const server = new Hono<FeatureEnv>();
    server.use('*', async (c, next) => {
      c.set('principal', 'm_juno');
      return next();
    });
    server.route('/', proxied);
    return { server, asked: service.asked };
  };

  it('a member reaches the endpoint their own screen declares, and not the one the desk’s screen does', async () => {
    const { server, asked } = door(['ext.member.belts.card']);
    expect((await server.request('/integrations/belts/roster')).status).toBe(200);
    const refused = await server.request('/integrations/belts/payouts');
    expect(refused.status).toBe(404);
    expect(asked.map((call) => call.url)).toEqual(['https://belts.example/roster']);
  });

  it('the answer is served in a sandbox, and its type is not sniffed', async () => {
    const { server } = door(['ext.member.belts.card']);
    const answered = await server.request('/integrations/belts/roster');
    expect(await answered.json()).toEqual({ rows: [] });
    expect(answered.headers.get('content-security-policy')).toMatch(/^sandbox /);
    expect(answered.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('a HEAD reaches the endpoint as a HEAD, with no body', async () => {
    const { server, asked } = door(['ext.member.belts.card']);
    expect((await server.request('/integrations/belts/roster', { method: 'HEAD' })).status).toBe(200);
    expect(asked).toEqual([{ url: 'https://belts.example/roster', method: 'HEAD' }]);
  });
});

describe('reachOf — what a bundle declares is what lies under its own prefix', () => {
  it('an endpoint outside the integration’s own prefix is no reach of its', () => {
    const declared = BundleSchema.parse({
      integration: 'belts',
      actions: {
        'ext.desk.belts.roster': {
          id: 'ext.desk.belts.roster',
          endpoints: {
            own: { url: '/integrations/belts/roster?view=summary', method: 'GET' },
            apps: { url: '/api/vex', method: 'POST' },
            anothers: { url: '/integrations/pay/payouts', method: 'GET' },
          },
        },
      },
    });
    expect(reachOf(declared, 'belts')).toEqual({ '/integrations/belts/roster': ['ext.desk.belts.roster'] });
  });
});
