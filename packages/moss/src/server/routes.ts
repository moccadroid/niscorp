import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { createHash, timingSafeEqual } from 'node:crypto';
import { callerScope } from '../artifactory';
import type { RunningManifest } from '../artifactory';
import type { Data } from '../data';
import type { Identity } from '../identity';
import type { NiscApp } from '../manifest';
import type { NiscRuntime, SessionVerifier } from '../runtime';
import type { CredentialAnswer } from '../feature';
import type { Env } from './moss-server';

export type RouteDeps = {
  app: Pick<NiscApp, 'resources'>;
  session: SessionVerifier;
  credentials: readonly FeatureCredential[];
  identity: Pick<Identity, 'resolve' | 'composeScope'>;
  running: Pick<RunningManifest, 'catalogFor'>;
  data: Pick<Data, 'routes'>;
  vexMaxRequestBytes?: number;
  vexOverNetwork?: boolean;
};

const DEFAULT_VEX_MAX_REQUEST_BYTES = 1024 * 1024;

export const mountRoutes = (server: Hono<Env>, { app, session, credentials, identity, running, data, vexMaxRequestBytes, vexOverNetwork }: RouteDeps): void => {
  server.use('*', authentication({ session, credentials, resolve: identity.resolve }));

  server.get('/catalog', (c) => {
    const principal = c.get('principal');
    const resolved = c.get('resolved');
    const { ids, hash } = running.catalogFor(resolved.roles, resolved.installed);
    return c.json({ principal, actions: ids, hash });
  });

  server.route(
    '/',
    data.routes<Env>({
      resources: app.resources,
      // Vex asks this again for a read that is still followed, and `caller` after
      // it: roles and tenant are resolved anew for both, not kept from the request.
      scope: async (c) => {
        const principal = c.get('principal');
        const resolved = await identity.resolve(principal);
        c.set('resolved', resolved);
        return callerScope(identity.composeScope(principal, resolved));
      },
      caller: (c) => c.get('resolved'),
      ...(vexOverNetwork === false ? { answers: (c) => isOwnRequest(c.env) } : {}),
      requestLimit: { maxBytes: vexMaxRequestBytes ?? DEFAULT_VEX_MAX_REQUEST_BYTES, appliesTo: (c) => !isOwnRequest(c.env) },
    }),
  );
};

export type FeatureCredential = { prefix: string; principalOf: (token: string, request: Request) => Promise<CredentialAnswer> };

export type AuthenticationDeps = {
  session: SessionVerifier;
  credentials: readonly FeatureCredential[];
  resolve: Identity['resolve'];
};

// The envs of the requests the server makes to itself. One that is not here came
// from outside, whatever host serves the app.
const ownRequests = new WeakSet<object>();

export const ownRequestEnv = (members: Record<string, unknown> = {}): Record<string, unknown> => {
  const env = { ...members };
  ownRequests.add(env);
  return env;
};

export const isOwnRequest = (env: unknown): boolean => env instanceof Object && ownRequests.has(env);

// What one shell's reads of one moment share: a screen that opens asks a dozen
// things at once, all as the same person. It is found by the env of the
// in-process request, so no network request has one. It is gone before the next
// moment, so a lookup that never answers stops no read after it.
export type SharedLookup = { out?: Promise<string | null> };
export const sharedLookups = new WeakMap<object, SharedLookup>();

const lookUp = (session: SessionVerifier, token: string, shared: SharedLookup | undefined): ReturnType<SessionVerifier> => {
  if (shared === undefined) return session(token);
  if (shared.out === undefined) {
    shared.out = Promise.resolve(token).then(session);
    setImmediate(() => delete shared.out);
  }
  return shared.out;
};

type Found = { principal: string | null; resolved: Env['Variables']['resolved'] } | { refused: { status: 401 | 403; error: string; message: string; headers?: Record<string, string> } };

const INVALID_TOKEN = { refused: { status: 401, error: 'invalid_token', message: 'The session token did not resolve to a principal.' } } as const;

const authenticateRequest = async (deps: AuthenticationDeps, header: string | undefined, request: Request, shared: SharedLookup | undefined): Promise<Found> => {
  if (header === undefined) return { principal: null, resolved: await deps.resolve(null) };
  const token = header.replace(/^bearer +/i, '');
  const credential = deps.credentials.find(({ prefix }) => token.startsWith(prefix));
  if (credential !== undefined) {
    const answer = await credential.principalOf(token, request);
    if ('refused' in answer) return answer;
    return { principal: answer.principal, resolved: await deps.resolve(answer.principal, answer.acting) };
  }
  const principal = await lookUp(deps.session, token, shared);
  if (principal === null) return INVALID_TOKEN;
  return { principal, resolved: await deps.resolve(principal) };
};

export const authentication =
  (deps: AuthenticationDeps): MiddlewareHandler<Env> =>
  async (c, next) => {
    let found: Found;
    try {
      found = await authenticateRequest(deps, c.req.header('Authorization'), c.req.raw, c.env instanceof Object ? sharedLookups.get(c.env) : undefined);
    } catch (error) {
      // A throw is the server's own trouble, not a failed sign-in: a 401 would
      // tell a client to throw its session away. None of the error's text is
      // sent: it can name a host, a table, a user.
      console.error('[moss] who is calling could not be found out — answering 500:', error);
      return c.json({ error: 'identity_failed', message: 'The server could not find out who is calling. Why is in its log, not here.' }, 500);
    }
    if ('refused' in found) return c.json({ error: found.refused.error, message: found.refused.message }, found.refused.status, found.refused.headers);
    c.set('principal', found.principal);
    c.set('resolved', found.resolved);
    return next();
  };

// Both sides are hashed first: `timingSafeEqual` throws on a length mismatch,
// and a bare length check would leak the key's length.
export const secretsEqual = (a: string, b: string): boolean =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

// Registration order is the security property: Hono runs matched handlers in
// the order they were added, so the app's gate is added before the key check
// and both before any route. The gate can only add a lock: the key check runs
// on every path it lets through. A wrong key is answered 404, as an unset one
// is: a stranger cannot tell the prefix is there.
export const guardOperator = (operator: Hono<Env>, opts: { key: string; gate?: NiscRuntime['operatorGate'] }): void => {
  const gate = opts.gate;
  if (gate !== undefined) {
    operator.use('*', async (c: Context<Env>, next) => {
      let wentOn = false;
      const answer = await gate(c, async () => {
        wentOn = true;
        await next();
      });
      // A gate that answers nothing has not refused: the key check decides.
      if (answer === undefined && !wentOn) await next();
      return answer;
    });
  }
  operator.use('*', async (c, next) => {
    const presented = c.req.header('x-operator-key') ?? '';
    if (opts.key === '' || !secretsEqual(presented, opts.key)) return c.json({ message: 'Not found.' }, 404);
    return next();
  });
};

export const operatorPrefix = (runtime: Pick<NiscRuntime, 'operatorKey' | 'operatorGate'>): Hono<Env> => {
  const operator = new Hono<Env>();
  guardOperator(operator, { key: runtime.operatorKey ?? '', gate: runtime.operatorGate });
  return operator;
};
