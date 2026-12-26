import { WebSocketServer } from 'ws';
import type { WebSocket as ServerSocket } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { SUBPROTOCOL } from '../protocol';
import type { SocketAccept, TransportSettings } from '../socket';

export type Upgradeable = {
  on: (event: 'upgrade', handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void) => unknown;
};

const MAX_MESSAGE_BYTES = 256 * 1024;

// A phone that goes away without closing leaves a connection that looks open until TCP gives up,
// and keeps its shell and its place until then. Every connection is pinged this often, and one that
// has not answered the last ping is closed. A browser that is awake answers by itself, whatever its moss.
const PING_EVERY_MS = 30_000;
// A ping waits behind the frames of its connection that are not compressed yet: one that never left is not one that
// went unanswered. A connection nothing can be written to any more is closed after so many sweeps all the same.
const SWEEPS_UNSENT = 6;

// `ws` compresses this many frames at one time for the whole process, 10 where nothing is said, and each takes a turn of
// the event loop: when many arrive at once their frames wait for one another, not for the processor.
const COMPRESSED_AT_ONCE = 100;
const COMPRESSED_FROM = 1024;

const compressionOf = (asked: TransportSettings['compression']): boolean | Record<string, unknown> =>
  asked === false ? false : { concurrencyLimit: COMPRESSED_AT_ONCE, ...(typeof asked === 'object' ? asked : {}) };

// `ws` heeds its own `threshold` only where neither side keeps a window between messages, which is not how it starts.
const compressedFrom = (asked: TransportSettings['compression']): number =>
  typeof asked === 'object' && typeof asked['threshold'] === 'number' ? asked['threshold'] : COMPRESSED_FROM;

// How late in its sweep a ping may leave and still be asked after at the next one.
const LATE_MS = 5000;

type Pinged = { sweeps: number; goneAfter: number };

export type Transport = {
  upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  close: () => void;
};

export const createTransport = (accept: SocketAccept, told?: TransportSettings): Transport => {
  const settings: TransportSettings = { ...accept.transport, ...told };
  const threshold = compressedFrom(settings.compression);
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: compressionOf(settings.compression),
    maxPayload: settings.maxMessageBytes ?? MAX_MESSAGE_BYTES,
    // Only `nisc` is answered: the other entry a terminal offers is its token,
    // which is not said back.
    handleProtocols: (offered) => (offered.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
  });
  // The ping a connection has not answered yet.
  const unanswered = new WeakMap<ServerSocket, Pinged>();
  const ping = (client: ServerSocket): void => {
    const askedAt = Date.now();
    const pinged: Pinged = { sweeps: 0, goneAfter: SWEEPS_UNSENT };
    unanswered.set(client, pinged);
    client.ping(undefined, false, () => {
      pinged.goneAfter = pinged.sweeps + (Date.now() - askedAt > LATE_MS ? 2 : 1);
    });
  };
  const pinging = setInterval(() => {
    for (const client of wss.clients) {
      const pinged = unanswered.get(client);
      if (pinged === undefined) {
        ping(client);
        continue;
      }
      pinged.sweeps += 1;
      if (pinged.sweeps >= pinged.goneAfter) client.terminate();
    }
  }, PING_EVERY_MS);
  pinging.unref();
  const answers = new WeakMap<IncomingMessage, readonly string[]>();
  wss.on('headers', (headers, req) => {
    for (const cookie of answers.get(req) ?? []) headers.push(`Set-Cookie: ${cookie}`);
  });
  const upgrade: Transport['upgrade'] = (req, socket, head) => {
    const url = req.url ?? '/';
    let ws: ServerSocket | undefined;
    let answered = false;
    let cookies: readonly string[] = [];
    // The request is answered at the first use of the connection: by then moss
    // has named the cookies the 101 carries. One `ws` will not upgrade leaves
    // `ws` undefined.
    const answer = (): ServerSocket | undefined => {
      if (answered) return ws;
      answered = true;
      answers.set(req, cookies);
      wss.handleUpgrade(req, socket, head, (opened) => {
        ws = opened;
        opened.on('pong', () => unanswered.delete(opened));
        // An 'error' nobody listens for is thrown by Node and ends the process.
        // `ws` has already closed the connection with the status that says why.
        opened.on('error', (error) => {
          console.warn(`[moss/node] a connection was closed on what it sent: ${error.message}`);
        });
      });
      return ws;
    };
    accept(url, {
      send: (text) => void answer()?.send(text, { compress: text.length >= threshold }),
      close: (code, reason) => void answer()?.close(code, reason),
      onMessage: (fn) => void answer()?.on('message', (data) => fn(String(data))),
      onClose: (fn) => {
        const opened = answer();
        if (opened === undefined) queueMicrotask(fn);
        else opened.on('close', () => fn());
      },
      upgrade: {
        offered: String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((entry) => entry.trim()),
        origin: req.headers.origin ?? null,
        host: req.headers.host ?? null,
        cookie: req.headers.cookie ?? null,
        peer: req.socket.remoteAddress ?? null,
        headers: req.headers,
        answer: (given) => void (cookies = given),
      },
    }).catch((error: unknown) => {
      console.error('[moss/node] a connection escaped accept:', error);
      try {
        answer()?.close(1011, 'accept failed');
      } catch {
        // Already gone.
      }
    });
  };
  return {
    upgrade,
    close: () => {
      clearInterval(pinging);
      for (const client of wss.clients) client.close(1001, 'server closing');
      wss.close();
    },
  };
};

export const listenForUpgrades = (httpServer: Upgradeable, path: string, upgrade: Transport['upgrade']): void => {
  httpServer.on('upgrade', (req, socket, head) => {
    // Any other is left for the listener that owns it (vite's HMR in dev).
    if (new URL(req.url ?? '/', 'http://nisc.local').pathname !== path) return;
    // Until moss answers the request, a peer that resets the raw socket would
    // be an 'error' nobody hears, which ends the process.
    socket.on('error', () => {});
    upgrade(req, socket, head);
  });
};
