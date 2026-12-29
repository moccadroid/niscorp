import { lookup as resolveHost } from 'node:dns';
import { get } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import { z } from 'zod';
import type { Client } from './connections';

export type KnownClient = Client & { redirects: readonly string[] };
export type FetchDocument = (url: URL) => Promise<unknown>;

const DYNAMIC_PREFIX = 'dyn_';
const LONGEST_DOCUMENT = 64 * 1024;
const LONGEST_ID = 4096;
const FETCH_MS = 5_000;
const KEPT_MS = 10 * 60_000;
const MOST_KEPT = 200;

const inside = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const) {
  inside.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [
  ['::', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const)
  inside.addSubnet(net, bits, 'ipv6');

// An IPv4 address written as IPv6 is matched by the IPv4 nets: node's BlockList reads it so.
export const isInside = (address: string): boolean => inside.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');

// Asked as the connection is made, so a name cannot answer one address to a check and another to the request.
const outsideOnly: LookupFunction = (hostname, options, callback) => {
  resolveHost(hostname, { ...options, all: true }, (error, addresses) => {
    const [first] = addresses ?? [];
    if (error !== null || first === undefined) return callback(error ?? new Error('no address'), '', 4);
    if (addresses.some(({ address }) => isInside(address))) return callback(new Error('the address is not a public one'), '', 4);
    return options.all === true ? callback(null, addresses) : callback(null, first.address, first.family);
  });
};

// A stranger names the address, so it is asked as one: https to a public address, no redirect, little and soon, and on a
// connection of its own — one the app already has open to that name was never asked where it goes.
export const fetchDocument: FetchDocument = (url) =>
  new Promise((resolve, reject) => {
    const request = get(url, { agent: false, lookup: outsideOnly, headers: { accept: 'application/json' }, signal: AbortSignal.timeout(FETCH_MS) }, (response) => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error(`it answered ${String(response.statusCode)}`));
        return;
      }
      const parts: Buffer[] = [];
      let length = 0;
      response.on('data', (part: Buffer) => {
        length += part.length;
        if (length > LONGEST_DOCUMENT) response.destroy(new Error('it is too long'));
        else parts.push(part);
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));
        } catch {
          reject(new Error('it is not JSON'));
        }
      });
    });
    request.on('error', reject);
  });

// Names nobody else can answer, so what is sent there needs no https.
export const ON_THIS_MACHINE = /^(localhost|127\.0\.0\.1|.+\.(localhost|test))$/;
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
export const isLoopback = (url: URL): boolean => url.protocol === 'http:' && LOOPBACK.includes(url.hostname);

// An app on somebody's computer or phone is answered at a scheme of its own: one that is a name of its maker's turned
// round (RFC 8252, 7.1: `com.example.app://`), or one of these. Any other scheme could be whatever this computer opens.
const APPS = ['chatgpt:', 'claude:', 'codex:', 'cursor:', 'raycast:', 'vscode:', 'vscode-insiders:', 'windsurf:', 'zed:'];
const MAKERS_OWN = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+:$/;
export const isAppAddress = (url: URL): boolean => APPS.includes(url.protocol) || MAKERS_OWN.test(url.protocol);

const isRedirect = (address: string): boolean => {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  return url.hash === '' && url.username === '' && url.password === '' && (url.protocol === 'https:' || isLoopback(url) || isAppAddress(url));
};

// A client on somebody's own computer listens on whatever port is free (RFC 8252, 7.3).
export const allowsRedirect = (client: Pick<KnownClient, 'redirects'>, address: string): boolean => {
  if (!isRedirect(address)) return false;
  if (client.redirects.includes(address)) return true;
  const asked = new URL(address);
  return (
    isLoopback(asked) &&
    client.redirects.some((known) => {
      const url = URL.canParse(known) ? new URL(known) : undefined;
      return url !== undefined && isLoopback(url) && url.hostname === asked.hostname && url.pathname === asked.pathname && url.search === asked.search;
    })
  );
};

// What a client calls itself is read by the person who lets it in: no line breaks, and nothing that turns the writing round.
const name = z
  .string()
  .transform((said) => said.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim())
  .pipe(z.string().min(1).max(100));
const redirects = z.array(z.string().max(2000)).min(1).max(20);
const DocumentSchema = z.looseObject({ client_id: z.string(), client_name: name.optional(), redirect_uris: redirects });
const RegisteredSchema = z.object({ n: name, r: redirects }).strict();
export const RegistrationSchema = z.looseObject({ client_name: name.optional(), redirect_uris: redirects });

// Registered with nothing kept: its id is what it said of itself, which is all a registration open to anybody is worth.
export const registeredId = (asked: z.infer<typeof RegistrationSchema>): string | undefined => {
  if (!asked.redirect_uris.every(isRedirect)) return undefined;
  const id = `${DYNAMIC_PREFIX}${Buffer.from(JSON.stringify({ n: asked.client_name ?? 'An assistant', r: asked.redirect_uris })).toString('base64url')}`;
  return id.length > LONGEST_ID ? undefined : id;
};

const registered = (id: string): KnownClient | undefined => {
  if (id.length > LONGEST_ID) return undefined;
  try {
    const said = RegisteredSchema.safeParse(JSON.parse(Buffer.from(id.slice(DYNAMIC_PREFIX.length), 'base64url').toString('utf8')));
    return said.success && said.data.r.every(isRedirect) ? { id, name: said.data.n, host: '', redirects: said.data.r } : undefined;
  } catch {
    return undefined;
  }
};

export type Clients = { find: (id: string) => Promise<KnownClient> };

export const createClients = (fetched: FetchDocument): Clients => {
  const kept = new Map<string, { client: KnownClient; until: number }>();
  const described = async (id: string): Promise<KnownClient> => {
    const url = new URL(id);
    if (url.protocol !== 'https:' || url.pathname === '/' || url.hash !== '' || url.username !== '' || url.password !== '' || isIP(url.hostname.replace(/^\[|\]$/g, '')) !== 0) {
      throw new Error('This assistant does not say who it is in a way that can be checked.');
    }
    // Why is not said: a stranger would learn which names inside there are.
    const document = await fetched(url).catch(() => {
      throw new Error(`This assistant says who it is at ${url.host}, and that could not be read.`);
    });
    const said = DocumentSchema.safeParse(document);
    if (!said.success || said.data.client_id !== id) throw new Error(`What ${url.host} says of this assistant is not about it.`);
    return { id, name: said.data.client_name ?? url.host, host: url.host, redirects: said.data.redirect_uris };
  };
  return {
    find: async (id) => {
      if (id.startsWith(DYNAMIC_PREFIX)) {
        const client = registered(id);
        if (client === undefined) throw new Error('This assistant is not registered here.');
        return client;
      }
      if (!URL.canParse(id)) throw new Error('This assistant is not registered here.');
      const now = Date.now();
      const known = kept.get(id);
      if (known !== undefined && known.until > now) return known.client;
      const client = await described(id);
      if (kept.size >= MOST_KEPT) kept.clear();
      kept.set(id, { client, until: now + KEPT_MS });
      return client;
    },
  };
};
