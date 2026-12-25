import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Replay } from '../feature';
import { RegistrationSchema, allowsRedirect, isAppAddress, isLoopback, registeredId } from './clients';
import type { Clients, KnownClient } from './clients';
import { ACCESS_MS, KEY_PREFIX, REFRESH_PREFIX, hashOf, rowsOf, secretOf } from './connections';
import type { Connections, Tokens } from './connections';

export const AGENTS_BASE = '/api/agents';
export const AGENTS_PATH = `${AGENTS_BASE}/mcp`;
const SCOPE = 'configure';
const SCOPES = [SCOPE, 'offline_access'];
const CODE_MS = 5 * 60_000;
const LONGEST_REQUEST = 8192;

export const PATHS = {
  authorize: `${AGENTS_BASE}/authorize`,
  token: `${AGENTS_BASE}/token`,
  register: `${AGENTS_BASE}/register`,
  revoke: `${AGENTS_BASE}/revoke`,
  resource: `/.well-known/oauth-protected-resource${AGENTS_PATH}`,
  server: `/.well-known/oauth-authorization-server${AGENTS_BASE}`,
  serverBeside: `${AGENTS_BASE}/.well-known/openid-configuration`,
} as const;

export type Answered = { status: number; body?: unknown };

const AskedSchema = z
  .object({
    response_type: z.literal('code'),
    client_id: z.string().max(4096),
    redirect_uri: z.string().max(2000),
    code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    code_challenge_method: z.literal('S256'),
    state: z.string().max(4096).optional(),
    resource: z.string().max(2000).optional(),
  })
  .strip();
type Asked = z.infer<typeof AskedSchema>;

const CodeRow = z.object({
  person: z.string(),
  name: z.string(),
  client_id: z.string(),
  client_host: z.string(),
  options: z.array(z.string()),
  redirect_uri: z.string(),
  challenge: z.string(),
  expires_at: z.union([z.date(), z.string()]),
});
const RedeemSchema = z.looseObject({
  grant_type: z.literal('authorization_code'),
  code: z.string(),
  client_id: z.string(),
  redirect_uri: z.string(),
  code_verifier: z.string().min(43).max(128),
  resource: z.string().optional(),
});
const RefreshSchema = z.looseObject({ grant_type: z.literal('refresh_token'), refresh_token: z.string(), client_id: z.string(), resource: z.string().optional() });

const refused = (error: string, description: string, status = 400): Answered => ({ status, body: { error, error_description: description } });

// `local`: the answer goes to a program on the person's own computer, which any program there can say it is.
export type Asking = { name: string; host: string; goesTo: string; local: boolean };

export type OAuth = {
  challenge: string;
  resourceMetadata: Answered;
  serverMetadata: Answered;
  register: (body: unknown) => Answered;
  begin: (query: Record<string, string>) => { page: string } | { refused: string };
  asking: (request: string) => Promise<Asking>;
  allow: (request: string, person: string, options: readonly string[]) => Promise<{ to: string }>;
  refuse: (request: string) => Promise<{ to: string }>;
  token: (form: Record<string, unknown>) => Promise<Answered>;
  revoke: (form: Record<string, unknown>) => Promise<Answered>;
};

export type OAuthDeps = {
  // The address people open the app at, and the page of it a person allows an agent on: `page` is given the request.
  url: string;
  page: (request: string) => string;
  clients: Clients;
  connections: Connections;
  replay: Replay;
  mayConnect: (person: string) => Promise<boolean>;
};

const originOf = (url: string): string => {
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  if (parsed === undefined || (parsed.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1|.+\.(localhost|test))$/.test(parsed.hostname))) {
    throw new Error(
      `moss: the \`url\` of \`connect\` in \`createAgents\` is ${JSON.stringify(url)}. ` +
        `It is the address people open the app at, and is https anywhere but on this machine (localhost, or a name that ends in .localhost or .test).`,
    );
  }
  return parsed.origin;
};

export const createOAuth = ({ url, page, clients, connections, replay, mayConnect }: OAuthDeps): OAuth => {
  const origin = originOf(url);
  const issuer = `${origin}${AGENTS_BASE}`;
  const resource = `${origin}${AGENTS_PATH}`;
  const isHere = (asked: string | undefined): boolean => asked === undefined || asked.replace(/\/$/, '') === resource;

  const read = async (request: string): Promise<{ asked: Asked; client: KnownClient }> => {
    let said: unknown;
    try {
      said = request.length > LONGEST_REQUEST ? undefined : JSON.parse(Buffer.from(request, 'base64url').toString('utf8'));
    } catch {
      said = undefined;
    }
    const asked = AskedSchema.safeParse(said);
    if (!asked.success || !isHere(asked.data.resource)) throw new Error('This link is not whole. Connect again from the assistant.');
    const client = await clients.find(asked.data.client_id);
    if (!allowsRedirect(client, asked.data.redirect_uri)) throw new Error('This assistant asked to be answered at an address that is not its own.');
    return { asked: asked.data, client };
  };

  const backTo = ({ redirect_uri: address, state }: Asked, answer: Record<string, string>): { to: string } => {
    const to = new URL(address);
    for (const [key, value] of Object.entries({ ...answer, ...(state === undefined ? {} : { state }), iss: issuer })) to.searchParams.set(key, value);
    return { to: to.href };
  };

  const issued = ({ access, refresh }: Tokens): Answered => ({
    status: 200,
    body: { access_token: access, token_type: 'Bearer', expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: SCOPES.join(' ') },
  });

  const redeem = async (form: z.infer<typeof RedeemSchema>): Promise<Answered> => {
    const taken = CodeRow.safeParse(rowsOf(await replay('agents/code-take', { hash: hashOf(form.code) }))[0]).data;
    const verified = taken !== undefined && createHash('sha256').update(form.code_verifier).digest('base64url') === taken.challenge;
    if (taken === undefined || !verified || new Date(taken.expires_at).getTime() <= Date.now() || taken.client_id !== form.client_id || taken.redirect_uri !== form.redirect_uri) {
      return refused('invalid_grant', 'The code is not one, has run out, or was given to another client.');
    }
    if (!(await mayConnect(taken.person))) return refused('invalid_grant', 'The person who allowed this may not connect an assistant.');
    return issued(await connections.grant({ person: taken.person, client: { id: taken.client_id, name: taken.name, host: taken.client_host }, options: taken.options }));
  };

  return {
    challenge: `Bearer resource_metadata="${origin}${PATHS.resource}", scope="${SCOPE}"`,
    resourceMetadata: { status: 200, body: { resource, authorization_servers: [issuer], scopes_supported: SCOPES, bearer_methods_supported: ['header'] } },
    serverMetadata: {
      status: 200,
      body: {
        issuer,
        authorization_endpoint: `${origin}${PATHS.authorize}`,
        token_endpoint: `${origin}${PATHS.token}`,
        registration_endpoint: `${origin}${PATHS.register}`,
        revocation_endpoint: `${origin}${PATHS.revoke}`,
        scopes_supported: SCOPES,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      },
    },
    register: (body) => {
      const asked = RegistrationSchema.safeParse(body);
      const id = asked.success ? registeredId(asked.data) : undefined;
      if (!asked.success || id === undefined) return refused('invalid_redirect_uri', 'A client says where it is answered: an https address, http on localhost, or an app’s own scheme.');
      return {
        status: 201,
        body: {
          client_id: id,
          client_name: asked.data.client_name ?? 'An assistant',
          redirect_uris: asked.data.redirect_uris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
      };
    },
    begin: (query) => {
      const asked = AskedSchema.safeParse(query);
      if (!asked.success) return { refused: `The assistant’s request is not whole: ${asked.error.issues.map((issue) => issue.path.join('.')).join(', ')}.` };
      const request = Buffer.from(JSON.stringify(asked.data)).toString('base64url');
      return request.length > LONGEST_REQUEST ? { refused: 'The assistant’s request is too long.' } : { page: new URL(page(request), origin).href };
    },
    asking: async (request) => {
      const { asked, client } = await read(request);
      const to = new URL(asked.redirect_uri);
      const isApp = isAppAddress(to);
      return { name: client.name, host: client.host, goesTo: isApp ? `an app on this device (${to.protocol}//)` : to.host, local: isApp || isLoopback(to) };
    },
    allow: async (request, person, options) => {
      const { asked, client } = await read(request);
      if (!(await mayConnect(person))) throw new Error('You may not connect an assistant here.');
      connections.sweep();
      const code = secretOf('agc_');
      await replay('agents/code-add', {
        hash: hashOf(code),
        person,
        name: client.name,
        client_id: client.id,
        client_host: client.host,
        options,
        redirect_uri: asked.redirect_uri,
        challenge: asked.code_challenge,
        expires_at: new Date(Date.now() + CODE_MS).toISOString(),
      });
      return backTo(asked, { code });
    },
    refuse: async (request) => {
      const { asked, client } = await read(request);
      // Nobody vouches for who asked, and it was refused: an app is not opened for it.
      return client.host === '' && isAppAddress(new URL(asked.redirect_uri)) ? { to: '' } : backTo(asked, { error: 'access_denied' });
    },
    token: async (form) => {
      if (typeof form['resource'] === 'string' && !isHere(form['resource'])) return refused('invalid_target', 'This server answers for its own address alone.');
      const code = RedeemSchema.safeParse(form);
      if (code.success) return redeem(code.data);
      const again = RefreshSchema.safeParse(form);
      if (again.success) {
        const tokens = await connections.refresh(again.data.refresh_token, again.data.client_id, mayConnect);
        return tokens === undefined ? refused('invalid_grant', 'The refresh token is not one, has run out, or was ended.') : issued(tokens);
      }
      const known = form['grant_type'] === 'authorization_code' || form['grant_type'] === 'refresh_token';
      return known ? refused('invalid_request', 'The request is not whole.') : refused('unsupported_grant_type', 'Only a code or a refresh token is exchanged here.');
    },
    revoke: async (form) => {
      const token = form['token'];
      if (typeof token === 'string' && (token.startsWith(KEY_PREFIX) || token.startsWith(REFRESH_PREFIX))) await connections.revokeToken(token);
      return { status: 200 };
    },
  };
};
