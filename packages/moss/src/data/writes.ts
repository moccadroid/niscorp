import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { VexLive, WriteEvent } from '@niscorp/vex';
import type { Unsubscribe } from '@niscorp/nova';

export type WriteRequest = { header: (name: string) => string | undefined };

export type WriteListener = (event: WriteEvent, request: WriteRequest) => void;

// Never handed to a listener: one hears every write the routes serve, and
// would be handed the session of everybody who writes.
const CREDENTIALS: ReadonlySet<string> = new Set(['authorization', 'cookie', 'proxy-authorization']);

export const writeRequestOf = (header: (name: string) => string | undefined): WriteRequest => ({
  header: (name) => (CREDENTIALS.has(name.toLowerCase()) ? undefined : header(name)),
});

const SAID_NOTHING: WriteRequest = { header: () => undefined };

export type WriteNotifier = {
  subscribe: (listener: WriteListener) => () => void;
  within: <Ran>(request: WriteRequest, run: () => Ran) => Ran;
  report: (event: WriteEvent) => void;
};

export const createWriteNotifier = (): WriteNotifier => {
  const requests = new AsyncLocalStorage<WriteRequest>();
  const listeners = new Set<WriteListener>();
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    within: (request, run) => requests.run(request, run),
    report: (event) => {
      const request = requests.getStore() ?? SAID_NOTHING;
      for (const listener of [...listeners]) {
        try {
          listener(event, request);
        } catch (error) {
          console.error(`[moss:writes] somebody told of the write "${event.fingerprint}" failed. The others are still told:`, error);
        }
      }
    },
  };
};

// A live read of a shell. Paused, nothing is asked for it: whoever pauses it has it asked again before it is relied on.
export type LiveRead = {
  pause: () => void;
  // Rejects where it was not answered, and is paused still.
  resume: () => Promise<void>;
};

export type WireFollower = {
  ask: () => Promise<Response>;
  onChange: (handler: (body: unknown) => void) => Unsubscribe;
  handedOver: (body: unknown) => void;
  end: () => void;
};

export type WireFollowerConfig = {
  signal: AbortSignal;
  request: (live: VexLive) => Response | Promise<Response>;
  resultOf: (response: Response) => Promise<unknown>;
  // Where a read vex keeps answering is put for as long as it is followed.
  reads: Set<LiveRead>;
};

const digestOf = (body: unknown): string => createHash('sha256').update(JSON.stringify(body) ?? '').digest('base64');

export const createWireFollower = ({ signal: callSignal, request, resultOf, reads }: WireFollowerConfig): WireFollower => {
  const handlers = new Set<(body: unknown) => void>();
  let asking = new AbortController();
  let missed: { body: unknown } | undefined;
  let told: string | undefined;
  let answers = 0;

  const tell = (body: unknown): void => {
    answers += 1;
    const digest = digestOf(body);
    if (digest === told) return;
    if (handlers.size === 0) missed = { body };
    for (const handler of [...handlers]) handler(body);
    told = digest;
  };

  const ask = async (): Promise<Response> =>
    request({ signal: asking.signal, onChange: (response) => tell(response.result), onFollow: () => void reads.add(read) });

  const read: LiveRead = {
    pause: () => asking.abort(),
    resume: async () => {
      if (!asking.signal.aborted) return;
      const resumed = new AbortController();
      asking = resumed;
      const before = answers;
      try {
        const response = await ask();
        if (!response.ok) throw new Error(`moss: a live read was refused when it was asked again (${String(response.status)}).`);
        const body = await resultOf(response);
        // A change that came while this was read is the newer answer.
        if (!resumed.signal.aborted && answers === before) tell(body);
      } catch (error) {
        resumed.abort();
        throw error;
      }
    },
  };

  const end = (): void => {
    asking.abort();
    reads.delete(read);
  };
  if (callSignal.aborted) end();
  else callSignal.addEventListener('abort', end, { once: true });

  const onChange = (handler: (body: unknown) => void): Unsubscribe => {
    if (callSignal.aborted) return () => {};
    handlers.add(handler);
    if (missed !== undefined) {
      const { body } = missed;
      missed = undefined;
      handler(body);
    }
    return () => {
      handlers.delete(handler);
      if (handlers.size === 0) end();
    };
  };

  // The caller's continuation, which subscribes, runs in microtasks after the
  // response resolves: one macrotask later, anybody who meant to follow has.
  const handedOver = (body: unknown): void => {
    told ??= digestOf(body);
    setTimeout(() => {
      if (handlers.size === 0) end();
    }, 0);
  };

  return { ask, onChange, handedOver, end };
};
