import { z } from 'zod';
import { DefinitionValidationError } from '@niscorp/nova';
import { emitterOf, spanClock } from '../runtime';
import type { Emit, Telemetry, TelemetrySpan } from '../runtime';
import type { ShellHost, ShellSession } from '../shells';
import { sealSession } from '../identity';
import type { RememberedSessions } from '../identity';
import { CLOSE_AT_CAPACITY, CLOSE_INVALID_TOKEN, CLOSE_PROTOCOL_MISMATCH, CLOSE_SHELL_FAILED, PROTOCOL } from '../protocol';
import type { ServerMessage } from '../protocol';
import { authenticateUpgrade, parametersOf, protocolRefusal } from './handshake';
import type { UpgradeParameters, WarnedOnce } from './handshake';
import { createRevalidation } from './revalidation';
import type { MechanismReport } from '../liveness';
import type { Revalidation, SessionsTold } from './revalidation';
import { messageHandler } from './routing';
import { limitKeyOf, visitorReader } from './visitor';
import type { ReadVisitor, Visitor } from './visitor';

export type SessionSource = Pick<ShellHost, 'session'>;

export type PrincipalCatalog = { ids: readonly string[]; hash: string };

export type SocketConfig = {
  session: (token: string) => string | null | Promise<string | null>;
  catalog: (principal: string | null) => PrincipalCatalog | Promise<PrincipalCatalog>;
  shells?: SessionSource;
  page?: (path: string) => { host: SessionSource; inputs: Record<string, Record<string, unknown>>; connect?: 'press' } | undefined;
  anonymousShellMax?: number;
  anonymousShellMaxPerIp?: number;
  readVisitor?: ReadVisitor;
  // `0` or `Infinity` disables it.
  revalidateMs?: number;
  telemetry?: Telemetry;
  origins?: readonly string[];
  /** When each token's session ends, in milliseconds from now; a token with none is left out. */
  sessionsLastMs?: (tokens: readonly string[]) => Promise<ReadonlyMap<string, number>>;
  /** The revalidation pass runs only while the database does not tell of the sessions table: see `sessionsTold`. */
  sweepsUnheard?: boolean;
  remembered?: Pick<RememberedSessions, 'lookUp' | 'hold' | 'release' | 'settle'>;
};

export type Connection = {
  send: (text: string) => void;
  close: (code?: number, reason?: string) => void;
  onMessage: (fn: (text: string) => void) => void;
  onClose: (fn: () => void) => void;
  // `answer`: given by a transport that has not answered the request yet. It is
  // called once with the `Set-Cookie` values that answer is to carry.
  upgrade?: {
    offered: readonly string[];
    origin?: string | null;
    host?: string | null;
    cookie?: string | null;
    answer?: (cookies: readonly string[]) => void;
    peer?: string | null;
    headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  };
  // Set by the socket, never by a transport.
  seal?: (token: string) => Promise<string>;
};

export type TransportSettings = { compression?: boolean | Record<string, unknown>; maxMessageBytes?: number };

export type SocketAccept = ((url: string, connection: Connection) => Promise<void>) & { stop: () => void | Promise<void>; transport?: TransportSettings };

// `askAbout`: a principal's sessions may have ended; every connection of theirs asks the store now.
export type Socket = SocketAccept & { askAbout: (principal: string) => Promise<void>; sessionsTold: SessionsTold; sessionsReport: () => MechanismReport };

// A transport tells a close only to whoever already listens, and opening a
// session awaits. So the close is heard once, before those awaits, and kept:
// an undo registered after it runs at once.
type ConnectionClose = {
  ended: () => boolean;
  whenClosed: (undo: () => void) => void;
};

const closeOf = (connection: Connection): ConnectionClose => {
  let ended = false;
  const undoing: (() => void)[] = [];
  connection.onClose(() => {
    ended = true;
    for (const undo of undoing.splice(0)) undo();
  });
  return {
    ended: () => ended,
    whenClosed: (undo) => {
      if (ended) undo();
      else undoing.push(undo);
    },
  };
};

export const DEFAULT_ANONYMOUS_SHELL_MAX = 1000;

type AnonymousShellLimit = {
  acquire: (connection: Connection, ip: string | null) => 'taken' | 'full' | 'full for this ip';
  release: (connection: Connection) => void;
};

const createAnonymousShellLimit = (max: number, maxPerIp: number): AnonymousShellLimit => {
  // Kept by connection, not counted: a place given back twice (a refusal, then
  // the close it causes), or by a connection that never took one, changes nothing.
  const taken = new Map<Connection, string | null>();
  const perIp = new Map<string, number>();
  return {
    acquire: (connection, ip) => {
      if (taken.size >= max) return 'full';
      const key = ip === null ? null : limitKeyOf(ip);
      if (key !== null && (perIp.get(key) ?? 0) >= maxPerIp) return 'full for this ip';
      taken.set(connection, key);
      if (key !== null) perIp.set(key, (perIp.get(key) ?? 0) + 1);
      return 'taken';
    },
    release: (connection) => {
      const key = taken.get(connection);
      if (!taken.delete(connection) || key === null || key === undefined) return;
      const left = (perIp.get(key) ?? 1) - 1;
      if (left > 0) perIp.set(key, left);
      else perIp.delete(key);
    },
  };
};

const FailuresSchema = z.object({ failures: z.array(z.object({ id: z.string() })) });
const failedDefinitions = (error: DefinitionValidationError): string[] => {
  const parsed = FailuresSchema.safeParse(error.context);
  return parsed.success ? parsed.data.failures.map((failure) => failure.id) : [];
};

// The error's text is not sent: it can name a host, a table or a user, and
// this connection is nobody yet. The ids of definitions that failed
// validation are the exception.
const refusalOf = (error: unknown): ServerMessage => {
  const failures = error instanceof DefinitionValidationError ? failedDefinitions(error) : [];
  const refusal =
    error instanceof DefinitionValidationError && failures.length > 0
      ? `This session could not be opened — ${error.message}: ${failures.join(', ')}.`
      : "This session could not be opened. Why is in the server's log, not here.";
  return { type: 'error', code: 'session_failed', message: `${refusal} The refusal is this terminal's alone; the server is up.` };
};

type Span = (name: 'socket.upgrade' | 'socket.close', status: TelemetrySpan['status'], hasPrincipal: boolean) => void;
const spanOf = (emit: Emit | undefined): Span | undefined => {
  if (emit === undefined) return undefined;
  const clock = spanClock();
  return (name, status, hasPrincipal) => emit({ name, startUnixNano: clock.startUnixNano, endUnixNano: clock.endUnixNano(), status, attributes: { hasPrincipal } });
};

// A press waits in the terminal for the screen it was made on, for five seconds
// at most. It compares the first one it is sent, so that one has to be whole.
const PRESSED_WAIT_MS = 2000;

type Opening = (token: string | null, principal: string | null) => Promise<ShellSession>;
const openingOf = (config: Pick<SocketConfig, 'shells' | 'page'>, { seed, path }: UpgradeParameters, visitor: Visitor | null): Opening | undefined => {
  const route = path === undefined ? undefined : config.page?.(path);
  const host = route?.host ?? config.shells;
  if (host === undefined) return undefined;

  const ofPage = route === undefined ? {} : { inputs: route.inputs, ...(route.connect === 'press' ? { waitMs: PRESSED_WAIT_MS } : {}) };
  return (token, principal) => host.session(token, principal, { ...(seed === undefined ? {} : { seed }), ...ofPage, visitor });
};

const AT_CAPACITY: ServerMessage = { type: 'error', code: 'at_capacity', message: 'This server is serving as many terminals with nobody signed in as it is set to. Try again in a moment.' };
const AT_CAPACITY_FOR_IP: ServerMessage = {
  type: 'error',
  code: 'at_capacity',
  message: 'This server is serving as many terminals with nobody signed in from this IP as it is set to. Close one, or try again in a moment.',
};

const served = async (
  config: Pick<SocketConfig, 'catalog'>,
  connection: Connection,
  send: (message: ServerMessage) => void,
  close: ConnectionClose,
  opening: { session: Opening | undefined; delta: boolean },
  who: { token: string | null; principal: string | null },
): Promise<ShellSession | undefined> => {
  const { ids, hash } = await config.catalog(who.principal);
  if (close.ended()) return undefined;
  send({ type: 'hello', protocol: PROTOCOL, principal: who.principal, catalog: { actions: ids, hash } });

  const session = await opening.session?.(who.token, who.principal);
  if (session === undefined) {
    // A terminal counts itself connected at the first frame, shell or none.
    if (!close.ended()) send({ type: 'frame', tree: [] });
    return undefined;
  }
  // One that closed while its shell was built is not attached, and is detached
  // all the same: that disposes a shell built for this connection alone.
  if (!close.ended()) session.attach(connection, { delta: opening.delta });
  close.whenClosed(() => session.detach(connection));
  return session;
};

type SocketState = { config: SocketConfig; foreignPageWarning: WarnedOnce; revalidation: Revalidation; anonymousShells: AnonymousShellLimit; readVisitor: ReadVisitor };

const open = async (state: SocketState, url: string, connection: Connection, send: (message: ServerMessage) => void, span: Span | undefined, found: { principal: boolean }): Promise<void> => {
  const { config, foreignPageWarning, revalidation, anonymousShells, readVisitor } = state;
  const params = parametersOf(url);
  const mismatch = protocolRefusal(params);
  if (mismatch !== undefined) {
    send(mismatch);
    connection.close(CLOSE_PROTOCOL_MISMATCH, 'protocol mismatch');
    return;
  }
  const asking = await authenticateUpgrade(url, connection.upgrade, config, foreignPageWarning);
  if (asking === 'invalid_token') {
    span?.('socket.upgrade', 'refused', false);
    send({ type: 'error', code: 'invalid_token', message: 'The session token did not resolve to a principal.' });
    connection.close(CLOSE_INVALID_TOKEN, 'invalid token');
    return;
  }
  const { token, principal, seal } = asking;
  found.principal = principal !== null;
  if (asking.cookies.length > 0) connection.upgrade?.answer?.(asking.cookies);
  if (seal !== null) connection.seal = (granted) => sealSession(seal, granted);
  if (asking.sealLost) {
    send({ type: 'error', code: 'seal_not_kept', message: 'This browser did not keep the cookie a sealed sign-in is opened with. Sign in again: it will be handed over as a token.' });
  }

  // The place is taken before anything is awaited for the shell: arrivals in
  // one moment each find the count the one before left.
  const visitor = readVisitor(connection.upgrade);
  const session = openingOf(config, params, visitor);
  const place = principal === null && session !== undefined ? anonymousShells.acquire(connection, visitor?.ip ?? null) : 'taken';
  if (place !== 'taken') {
    span?.('socket.upgrade', 'refused', false);
    send(place === 'full' ? AT_CAPACITY : AT_CAPACITY_FOR_IP);
    connection.close(CLOSE_AT_CAPACITY, 'at capacity');
    return;
  }

  revalidation.track(connection, token !== null && token !== '' && principal !== null ? { token, principal } : null);
  // Before anything below awaits (`closeOf`).
  const close = closeOf(connection);
  close.whenClosed(() => revalidation.release(connection));
  close.whenClosed(() => anonymousShells.release(connection));
  if (span !== undefined) close.whenClosed(() => span('socket.close', 'ok', principal !== null));

  const attached = await served(config, connection, send, close, { session, delta: params.delta === '1' }, { token, principal });

  span?.('socket.upgrade', 'ok', principal !== null);

  connection.onMessage(messageHandler(attached, connection, send));
};

export const createSocket = (config: SocketConfig): Socket => {
  const emit = emitterOf(config.telemetry);
  const revalidation = createRevalidation(config);
  const anonymousShells = createAnonymousShellLimit(config.anonymousShellMax ?? DEFAULT_ANONYMOUS_SHELL_MAX, config.anonymousShellMaxPerIp ?? Infinity);
  const state: SocketState = { config, foreignPageWarning: { warned: false }, revalidation, anonymousShells, readVisitor: config.readVisitor ?? visitorReader({}) };

  // `accept` never rejects: a transport calls it without awaiting, and an
  // unhandled rejection ends the process for every session on it.
  const accept = async (url: string, connection: Connection): Promise<void> => {
    const send = (message: ServerMessage): void => connection.send(JSON.stringify(message));
    const span = spanOf(emit);
    const found = { principal: false };
    try {
      await open(state, url, connection, send, span, found);
    } catch (error) {
      console.error('[moss/socket] refused a session:', error);
      span?.('socket.upgrade', 'error', found.principal);
      revalidation.release(connection);
      anonymousShells.release(connection);
      try {
        send(refusalOf(error));
        connection.close(CLOSE_SHELL_FAILED, 'session failed');
      } catch {
        // The transport is already gone: nobody is left to tell.
      }
    }
  };

  return Object.assign(accept, { stop: revalidation.stop, askAbout: revalidation.askAbout, sessionsTold: revalidation.sessionsTold, sessionsReport: revalidation.report });
};
