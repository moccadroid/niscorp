import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createWire, browserEnv, readDocumentSnapshot } from '../src/client';
import type { WireEnv } from '../src/client';
import { CLOSE_AT_CAPACITY, CLOSE_INVALID_TOKEN, CLOSE_PROTOCOL_MISMATCH, CLOSE_SHELL_FAILED, CLOSE_SIGNED_OUT, ClientMessageSchema, PROTOCOL, encodeDelta, frameHash, offeredToken } from '../src/protocol';

class FakeSocket {
  static instances: FakeSocket[] = [];
  static last(): FakeSocket {
    const s = FakeSocket.instances[FakeSocket.instances.length - 1];
    if (s === undefined) throw new Error('no socket constructed yet');
    return s;
  }
  url: string;
  offered: string[];
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(upgrade: { url: string; offered: string[] }) {
    this.url = upgrade.url;
    this.offered = upgrade.offered;
    FakeSocket.instances.push(this);
  }
  // Everything the wire sends is checked against the schema the server parses with.
  send(text: string): void {
    ClientMessageSchema.parse(JSON.parse(text));
    this.sent.push(text);
  }
  close(): void {
    this.closed = true;
  }
  open(): void {
    this.onopen?.();
  }
  // What a server that has attached the connection says first.
  serve(): void {
    this.open();
    this.emit({ type: 'frame', tree: [] });
  }
  emit(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  serverClose(code: number): void {
    this.onclose?.({ code });
  }
  envelopes(): Record<string, unknown>[] {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

const makeStorage = () => {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? (map.get(k) as string) : null),
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
};

let storage: ReturnType<typeof makeStorage>;
let resumers: (() => void)[];
let pageVisible: boolean;
const pageComesBack = (): void => {
  for (const resumed of resumers) resumed();
};

const env = (tokenKey = 'nisc.token'): WireEnv => ({
  tokens: {
    load: () => storage.getItem(tokenKey),
    save: (token) => storage.setItem(tokenKey, token),
    clear: () => storage.removeItem(tokenKey),
  },
  socket: (upgrade) => new FakeSocket(upgrade) as unknown as WebSocket,
  defaultUrl: () => 'ws://default.local/socket',
  onResume: (resumed) => {
    resumers.push(resumed);
    return () => void (resumers = resumers.filter((r) => r !== resumed));
  },
  visible: () => pageVisible,
});

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  storage = makeStorage();
  resumers = [];
  pageVisible = true;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const URL = 'ws://test/socket';

const upgrade = (socket: FakeSocket): { target: string; token: string | null } => {
  const parsed = new globalThis.URL(socket.url);
  return { target: `${parsed.protocol}//${parsed.host}${parsed.pathname}`, token: offeredToken(socket.offered) };
};

describe('the wire — connect + snapshot', () => {
  it('connects immediately, anonymous when the token slot is empty', () => {
    createWire({ url: URL, env: env() });
    expect(FakeSocket.instances).toHaveLength(1);
    expect(upgrade(FakeSocket.last())).toEqual({ target: URL, token: null });
  });

  it('falls back to the env defaultUrl when no url is configured', () => {
    createWire({ env: env() });
    expect(upgrade(FakeSocket.last()).target).toBe('ws://default.local/socket');
  });

  it('rides the stored token up on connect', () => {
    storage.setItem('nisc.token', 'tok-1');
    createWire({ url: URL, env: env() });
    expect(upgrade(FakeSocket.last()).token).toBe('tok-1');
  });

  it('no address it ever connects to carries the token', () => {
    storage.setItem('nisc.token', 'tok-1');
    const wire = createWire({ url: URL, env: env() });
    FakeSocket.last().serve();
    FakeSocket.last().emit({ type: 'session', token: 'tok-2' });
    FakeSocket.last().serve();
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(60_000);
    wire.reset();
    expect(FakeSocket.instances.length).toBeGreaterThanOrEqual(3);
    expect(FakeSocket.instances.map((socket) => upgrade(socket).token)).toContain('tok-2');
    for (const socket of FakeSocket.instances) expect(socket.url).not.toMatch(/tok-|token/);
  });

  it('honours a custom token slot', () => {
    storage.setItem('my.key', 'tok-2');
    createWire({ url: URL, env: env('my.key') });
    expect(upgrade(FakeSocket.last()).token).toBe('tok-2');
  });

  it('frame and render messages accumulate into the snapshot, notifying subscribers', () => {
    const wire = createWire({ url: URL, env: env() });
    let ticks = 0;
    wire.subscribe(() => (ticks += 1));
    FakeSocket.last().emit({ type: 'frame', tree: [{ type: 'text', value: 'hi' }] });
    FakeSocket.last().emit({ type: 'render', canvas: 'main', tree: [{ type: 'text', value: 'row' }] });
    const snap = wire.snapshot();
    expect(snap.frame).toEqual([{ type: 'text', value: 'hi' }]);
    expect(snap.trees.get('main')).toEqual([{ type: 'text', value: 'row' }]);
    // The first frame is also the connection opening.
    expect(ticks).toBe(3);
  });

  // The socket is opened first: a connecting WebSocket throws on `send`.
  it('sends event and publish envelopes on the socket', () => {
    const wire = createWire({ url: URL, env: env() });
    FakeSocket.last().serve();
    wire.dispatch('main', { type: 'ui:click', ref: 'save' } as never);
    wire.publish('refresh');
    wire.publish('sel', { id: 7 });
    expect(FakeSocket.last().envelopes()).toEqual([
      { type: 'event', canvas: 'main', event: { type: 'ui:click', ref: 'save' } },
      { type: 'publish', channel: 'refresh' },
      { type: 'publish', channel: 'sel', payload: { id: 7 } },
    ]);
  });

  it('drops publishes while the socket is not open, and does not replay them', () => {
    const wire = createWire({ url: URL, env: env() });
    wire.publish('refresh');
    expect(FakeSocket.last().envelopes()).toEqual([]);
    FakeSocket.last().serve();
    expect(FakeSocket.last().envelopes()).toEqual([]);
    wire.publish('refresh');
    expect(FakeSocket.last().envelopes()).toEqual([{ type: 'publish', channel: 'refresh' }]);
  });

  it('starts from the page’s snapshot when it was drawn for who this terminal is, and names its seed once', () => {
    const drawn = { frame: [{ type: 'text' as const, value: 'page' }], trees: { main: [{ type: 'text' as const, value: 'row' }] }, seed: 'abcdef0123', principal: false };
    const wire = createWire({ url: URL, env: env(), initial: drawn });
    expect(wire.snapshot().frame).toEqual(drawn.frame);
    expect(wire.snapshot().trees.get('main')).toEqual(drawn.trees.main);
    expect(FakeSocket.last().url).toContain('seed=abcdef0123');
    FakeSocket.last().serverClose(4403);
    expect(FakeSocket.last().url).not.toContain('seed=');
  });

  it('does not start from a page drawn for somebody else', () => {
    storage.setItem('nisc.token', 'tok');
    const wire = createWire({ url: URL, env: env(), initial: { frame: [{ type: 'text', value: 'lock screen' }], trees: {}, seed: 'abcdef0123', principal: false } });
    expect(wire.snapshot().frame).toEqual([]);
    expect(FakeSocket.last().url).not.toContain('seed=');
  });
});

describe('the wire — reset', () => {
  it('asks the server on an open socket, keeping the session and the token', () => {
    storage.setItem('nisc.token', 'tok');
    const wire = createWire({ url: URL, env: env() });
    FakeSocket.last().serve();

    wire.reset();

    expect(FakeSocket.last().envelopes()).toEqual([{ type: 'reset' }]);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(storage.getItem('nisc.token')).toBe('tok');
  });

  it('on a dead socket it reconnects NOW rather than waiting out the backoff', () => {
    storage.setItem('nisc.token', 'tok');
    const wire = createWire({ url: URL, env: env() });
    FakeSocket.last().serve();
    FakeSocket.last().serverClose(1006);
    expect(wire.status()).toBe('closed');
    expect(FakeSocket.instances).toHaveLength(1);

    wire.reset();

    expect(FakeSocket.instances).toHaveLength(2);
    expect(upgrade(FakeSocket.last()).token).toBe('tok');
    expect(wire.status()).toBe('connecting');
  });

  it('does nothing after dispose', () => {
    const wire = createWire({ url: URL, env: env() });
    FakeSocket.last().serve();
    wire.dispose();
    const before = FakeSocket.last().sent.length;
    wire.reset();
    expect(FakeSocket.last().sent).toHaveLength(before);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  describe('while a connect is in flight', () => {
    const row = (value: string): { type: 'text'; value: string }[] => [{ type: 'text', value }];
    const resetWhileConnecting = (): { wire: ReturnType<typeof createWire>; first: FakeSocket; second: FakeSocket } => {
      const wire = createWire({ url: URL, env: env() });
      const first = FakeSocket.last();
      wire.reset();
      return { wire, first, second: FakeSocket.last() };
    };

    it('lets go of the socket it was waiting on', () => {
      const { first, second } = resetWhileConnecting();
      expect(second).not.toBe(first);
      expect(first.closed).toBe(true);
    });

    it('one socket writes the snapshot: what the other still says is not heard', () => {
      const { wire, first, second } = resetWhileConnecting();
      second.serve();
      second.emit({ type: 'render', canvas: 'main', tree: row('from the second') });
      first.serve();
      first.emit({ type: 'render', canvas: 'main', tree: row('from the first') });
      expect(wire.snapshot().trees.get('main')).toEqual(row('from the second'));
    });

    it('the other closing is not the connection closing, and schedules no third', () => {
      const { wire, first, second } = resetWhileConnecting();
      second.serve();
      first.serverClose(1006);
      expect(wire.status()).toBe('open');
      vi.advanceTimersByTime(20_000);
      expect(FakeSocket.instances).toHaveLength(2);
    });

    it('a sign-out heard on the other signs nobody out', () => {
      storage.setItem('nisc.token', 'tok');
      const { first, second } = resetWhileConnecting();
      second.serve();
      first.serverClose(CLOSE_SIGNED_OUT);
      expect(storage.getItem('nisc.token')).toBe('tok');
      expect(FakeSocket.instances).toHaveLength(2);
    });
  });
});

describe('the wire — back', () => {
  it('sends the gesture up, naming no canvas', () => {
    const wire = createWire({ url: URL, env: env() });
    FakeSocket.last().serve();

    wire.back();

    expect(FakeSocket.last().envelopes()).toEqual([{ type: 'back' }]);
  });

  it('is dropped on a dead socket rather than queued for the reconnect', () => {
    const wire = createWire({ url: URL, env: env() });
    FakeSocket.last().serve();
    FakeSocket.last().serverClose(1006);

    wire.back();

    expect(FakeSocket.last().envelopes()).toEqual([]);
  });

  it('does nothing after dispose', () => {
    const wire = createWire({ url: URL, env: env() });
    FakeSocket.last().serve();
    wire.dispose();
    wire.back();
    expect(FakeSocket.last().envelopes()).toEqual([]);
  });
});

describe('the wire — session lifecycle (become)', () => {
  it('a session grant stores the token and reconnects authenticated, blanking the screen', () => {
    const wire = createWire({ url: URL, env: env() });
    const first = FakeSocket.last();
    first.emit({ type: 'frame', tree: [{ type: 'text', value: 'anon' }] });

    first.emit({ type: 'session', token: 'granted-1' });

    expect(storage.getItem('nisc.token')).toBe('granted-1');
    expect(first.closed).toBe(true);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(upgrade(FakeSocket.last()).token).toBe('granted-1');
    expect(wire.snapshot().frame).toEqual([]);
    expect(wire.snapshot().trees.size).toBe(0);
  });

  it('SIGNED_OUT (4403) clears the token and reconnects anonymous', () => {
    storage.setItem('nisc.token', 'tok');
    createWire({ url: URL, env: env() });
    expect(upgrade(FakeSocket.last()).token).toBe('tok');

    FakeSocket.last().serverClose(CLOSE_SIGNED_OUT);

    expect(storage.getItem('nisc.token')).toBeNull();
    expect(FakeSocket.instances).toHaveLength(2);
    expect(upgrade(FakeSocket.last())).toEqual({ target: URL, token: null });
  });

  it('INVALID_TOKEN (4401) drops the stale token and reconnects anonymous — never loops on it', () => {
    storage.setItem('nisc.token', 'stale');
    createWire({ url: URL, env: env() });

    FakeSocket.last().serverClose(CLOSE_INVALID_TOKEN);

    expect(storage.getItem('nisc.token')).toBeNull();
    expect(FakeSocket.instances).toHaveLength(2);
    expect(upgrade(FakeSocket.last())).toEqual({ target: URL, token: null });

    vi.advanceTimersByTime(120_000);
    const staleSockets = FakeSocket.instances.filter((s) => upgrade(s).token === 'stale');
    expect(staleSockets).toHaveLength(1);
  });
});

describe('the wire — reconnect backoff', () => {
  it('an abnormal close backs off with growing delay, and a connection that was served a screen resets it', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0); // The delay collapses to ceiling/2, which makes it deterministic
    createWire({ url: URL, env: env() });
    expect(FakeSocket.instances).toHaveLength(1);

    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(499);
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);

    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(999);
    expect(FakeSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(3);

    FakeSocket.last().serve();
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(500);
    expect(FakeSocket.instances).toHaveLength(4);
  });

  const refusedWith = (code: number, said: Record<string, unknown>[]): void => {
    const socket = FakeSocket.last();
    socket.open();
    for (const message of said) socket.emit(message);
    socket.serverClose(code);
  };
  const waitsBefore = (connects: number, refuse: () => void): number[] => {
    const waits: number[] = [];
    for (let i = 0; i < connects; i += 1) {
      refuse();
      const before = FakeSocket.instances.length;
      const from = Date.now();
      while (FakeSocket.instances.length === before) vi.advanceTimersToNextTimer();
      waits.push(Date.now() - from);
    }
    return waits;
  };

  it('a connection that is refused at capacity each time is tried again more and more slowly, up to the cap', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    createWire({ url: URL, env: env() });
    const atCapacity = { type: 'error', code: 'at_capacity', message: 'This server is serving as many terminals with nobody signed in as it is set to. Try again in a moment.' };

    expect(waitsBefore(7, () => refusedWith(CLOSE_AT_CAPACITY, [atCapacity]))).toEqual([500, 1000, 2000, 4000, 8000, 15_000, 15_000]);
  });

  it('so is one whose session the server could not open, though it had said hello', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    createWire({ url: URL, env: env() });
    const hello = { type: 'hello', protocol: PROTOCOL, principal: null, catalog: { actions: [], hash: 'h' } };
    const failed = { type: 'error', code: 'session_failed', message: 'The session was refused.' };

    expect(waitsBefore(3, () => refusedWith(CLOSE_SHELL_FAILED, [hello, failed]))).toEqual([500, 1000, 2000]);
  });

  it('a connection that was served a screen and then dropped is tried again after the first, short wait, however often it had been refused before', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    createWire({ url: URL, env: env() });
    const atCapacity = { type: 'error', code: 'at_capacity', message: 'no place' };
    waitsBefore(4, () => refusedWith(CLOSE_AT_CAPACITY, [atCapacity]));

    const served = [{ type: 'hello', protocol: PROTOCOL, principal: null, catalog: { actions: [], hash: 'h' } }, { type: 'frame', tree: [] }];
    expect(waitsBefore(1, () => refusedWith(1006, served))).toEqual([500]);
  });

  it('dispose stops reconnects and closes the live socket', () => {
    const wire = createWire({ url: URL, env: env() });
    const sock = FakeSocket.last();
    wire.dispose();
    expect(sock.closed).toBe(true);
    sock.serverClose(1006);
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });
});

describe('the wire — a page that is hidden', () => {
  const MINUTE = 60_000;
  const press = { type: 'ui:click', ref: 'save' } as never;
  const home = [{ type: 'text' as const, value: 'home' }];
  const servedThenHidden = (host: WireEnv = env()): ReturnType<typeof createWire> => {
    const wire = createWire({ url: URL, env: host });
    FakeSocket.last().serve();
    FakeSocket.last().emit({ type: 'render', canvas: 'main', tree: home });
    pageVisible = false;
    return wire;
  };
  const connects = (): number => FakeSocket.instances.length;

  it('whose connection drops waits between five and ten minutes', () => {
    for (const [drawn, waitsMs] of [
      [0, 5 * MINUTE],
      [1, 10 * MINUTE],
    ] as const) {
      FakeSocket.instances = [];
      pageVisible = true;
      vi.spyOn(Math, 'random').mockReturnValue(drawn);
      servedThenHidden();
      FakeSocket.last().serverClose(1006);
      vi.advanceTimersByTime(waitsMs - 1);
      expect(connects()).toBe(1);
      vi.advanceTimersByTime(1);
      expect(connects()).toBe(2);
    }
  });

  it('is connected at once when it is looked at, once, and the wait it was in is over', () => {
    servedThenHidden();
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(2 * MINUTE);
    pageVisible = true;
    pageComesBack();
    expect(connects()).toBe(2);
    FakeSocket.last().serve();
    vi.advanceTimersByTime(20_000);
    expect(connects()).toBe(2);
  });

  it('on a host that never says the page is shown again is connected within half a minute of being shown', () => {
    const { onResume: _, ...silent } = env();
    servedThenHidden(silent);
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(2 * MINUTE);
    expect(connects()).toBe(1);
    pageVisible = true;
    vi.advanceTimersByTime(30_000);
    expect(connects()).toBe(2);
  });

  it('is left alone when the network comes back, whether its connection is closed or reads open still', () => {
    servedThenHidden();
    pageComesBack();
    expect(FakeSocket.last().sent).toEqual([]);
    FakeSocket.last().serverClose(1006);
    pageComesBack();
    expect(connects()).toBe(1);
  });

  it('that was closed before it was hidden makes the one try it was waiting for, and waits long after that', () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    createWire({ url: URL, env: env() });
    FakeSocket.last().serverClose(1006);
    pageVisible = false;
    vi.advanceTimersByTime(1000);
    expect(connects()).toBe(2);
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(9 * MINUTE);
    expect(connects()).toBe(2);
  });

  it('with a press waiting is connected in time for it, whether pressed before the connection dropped or after', () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const served = (): void => {
      FakeSocket.last().serve();
      FakeSocket.last().emit({ type: 'render', canvas: 'main', tree: home });
    };
    const pressed = [{ type: 'event', canvas: 'main', event: press }];

    const wire = servedThenHidden();
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(3 * MINUTE);
    wire.dispatch('main', press);
    vi.advanceTimersByTime(1000);
    expect(connects()).toBe(2);
    served();
    expect(FakeSocket.last().envelopes()).toEqual(pressed);

    pageVisible = true;
    FakeSocket.last().serverClose(1006);
    pageComesBack();
    wire.dispatch('main', press);
    pageVisible = false;
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(1000);
    expect(connects()).toBe(4);
    served();
    expect(FakeSocket.last().envelopes()).toEqual(pressed);
    expect(wire.droppedEvents()).toBe(0);
  });

  it('that is pressed on by its own code all the time while the server is away is retried as slowly as a page on screen', () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const wire = servedThenHidden();
    FakeSocket.last().serverClose(1006);
    for (let second = 0; second < 300; second += 1) {
      wire.dispatch('main', press);
      const { length } = FakeSocket.instances;
      vi.advanceTimersByTime(1000);
      if (FakeSocket.instances.length > length) FakeSocket.last().serverClose(1006);
    }
    expect(connects()).toBeLessThan(16);
  });

  it('on a device that sleeps does not take the time it slept for time it waited', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    servedThenHidden();
    FakeSocket.last().serverClose(1006);
    for (let waking = 0; waking < 4; waking += 1) {
      vi.setSystemTime(Date.now() + 60 * MINUTE);
      vi.advanceTimersToNextTimer();
    }
    expect(connects()).toBe(1);
    vi.advanceTimersByTime(MINUTE);
    expect(connects()).toBe(2);
  });

  it('that is said to be back just before it is visible is checked as soon as it is', () => {
    servedThenHidden();
    pageComesBack();
    pageVisible = true;
    vi.advanceTimersByTime(250);
    expect(FakeSocket.last().envelopes()).toEqual([{ type: 'resync' }]);

    pageVisible = false;
    FakeSocket.last().serverClose(1006);
    FakeSocket.last().serve();
    FakeSocket.last().serverClose(1006);
    const before = connects();
    pageComesBack();
    pageVisible = true;
    vi.advanceTimersByTime(250);
    expect(connects()).toBe(before + 1);
  });

  it('is connected at once by a reset while it waits, and never once it is disposed', () => {
    const wire = servedThenHidden();
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(MINUTE);
    wire.reset();
    expect(connects()).toBe(2);
    FakeSocket.last().serverClose(1006);
    pageComesBack();
    wire.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('that somebody is signed out of connects again as nobody at once', () => {
    storage.setItem('nisc.token', 'tok');
    servedThenHidden();
    FakeSocket.last().serverClose(CLOSE_SIGNED_OUT);
    expect(connects()).toBe(2);
    expect(upgrade(FakeSocket.last()).token).toBeNull();
  });

  it('is what the host says it is: one that says nothing is on screen, as is a browser’s page that is shown and has no focus', () => {
    const { visible: _, ...silent } = env();
    servedThenHidden(silent);
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(1000);
    expect(connects()).toBe(2);

    const globals = globalThis as unknown as { document?: unknown };
    globals.document = { visibilityState: 'visible', hasFocus: () => false };
    try {
      expect(browserEnv().visible?.()).toBe(true);
    } finally {
      delete globals.document;
    }
  });
});

describe('the wire — inbound diagnostics', () => {
  it('surfaces server error frames instead of swallowing them', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    createWire({ url: URL, env: env() });
    FakeSocket.last().emit({ type: 'error', code: 'no_shell', message: 'This app serves no shell.' });
    expect(warn).toHaveBeenCalledOnce();
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('no_shell');
    expect(line).toContain('This app serves no shell.');
  });

  it('ignores hello/catalog silently (the terminal is grant-blind) but warns on protocol drift', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    createWire({ url: URL, env: env() });
    FakeSocket.last().emit({ type: 'hello', principal: null, catalog: { actions: [], hash: 'x' } });
    FakeSocket.last().emit({ type: 'catalog', actions: [], hash: 'y' });
    expect(warn).not.toHaveBeenCalled();

    FakeSocket.last().emit({ type: 'wat' });
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.[0])).toContain('wat');
  });
});

describe('the wire — what the server sends is parsed', () => {
  const row = { type: 'text', value: 'row' };
  const shown = (): { wire: ReturnType<typeof createWire>; socket: FakeSocket; warn: ReturnType<typeof vi.spyOn> } => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const wire = createWire({ url: URL, env: env(), delta: true });
    const socket = FakeSocket.last();
    socket.serve();
    socket.emit({ type: 'frame', tree: [row] });
    socket.emit({ type: 'render', canvas: 'main', tree: [row] });
    return { wire, socket, warn };
  };

  it.each([
    ['a render whose tree is not a list', { type: 'render', canvas: 'main', tree: 'rows' }],
    ['a render with a node of no kind nova has', { type: 'render', canvas: 'main', tree: [{ type: 'table', rows: [] }] }],
    ['a render with a broken node deep inside a good one', { type: 'render', canvas: 'main', tree: [{ type: 'component', name: 'Row', props: {}, children: [{ type: 'fragment', children: [{ type: 'text' }] }] }] }],
    ['a render with a node carrying a field no node has', { type: 'render', canvas: 'main', tree: [{ type: 'text', value: 'a', ink: 'red' }] }],
    ['a render that names no canvas', { type: 'render', tree: [row] }],
    ['a render with a field render does not have', { type: 'render', canvas: 'main', tree: [row], also: 'aside' }],
    ['a frame whose tree is not a tree', { type: 'frame', tree: [{ type: 'text', value: 7 }] }],
  ])('%s is said and not put on the screen', (_label, message) => {
    const { wire, socket, warn } = shown();
    const before = wire.snapshot();
    let ticks = 0;
    wire.subscribe(() => (ticks += 1));
    socket.emit(message);
    expect(wire.snapshot()).toBe(before);
    expect(ticks).toBe(0);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.[0])).toContain(message.type);
    expect(wire.status()).toBe('open');
  });

  it('text that is not JSON is said and dropped, not thrown into the socket', () => {
    const { wire, socket, warn } = shown();
    const before = wire.snapshot();
    expect(() => socket.onmessage?.({ data: '{"type":"render","canvas":"main"' })).not.toThrow();
    expect(wire.snapshot()).toBe(before);
    expect(warn).toHaveBeenCalledOnce();
    expect(wire.status()).toBe('open');
  });

  it('what it says of a message it cannot read is its type, never its text', () => {
    const { socket, warn } = shown();
    socket.emit({ type: 'session', token: 'st_SECRET', principal: 'usr_1' });
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.[0])).toContain('session');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('st_SECRET');
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it.each([
    ['names neither a token nor a sealed sign-in', { type: 'session' }],
    ['carries a token that is not text', { type: 'session', token: 7 }],
  ])('a session message that %s signs nobody in', (_label, message) => {
    const { socket, warn } = shown();
    socket.emit(message);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('a delta that rebuilds, to the checksum, something that is not a render is not put on the screen: it asks for whole frames', () => {
    const { wire, socket } = shown();
    const before = wire.snapshot();
    const base = JSON.stringify({ type: 'render', canvas: 'main', tree: [row] });
    const next = JSON.stringify({ type: 'render', canvas: 'main', tree: [{ type: 'table', rows: [] }] });
    socket.emit({ type: 'render-delta', canvas: 'main', ops: encodeDelta(base, next), hash: frameHash(next) });
    expect(wire.snapshot()).toBe(before);
    expect(socket.envelopes().filter((m) => m['type'] === 'resync')).toHaveLength(1);
  });

  it('a delta whose ops are not ops is not applied', () => {
    const { wire, socket, warn } = shown();
    const before = wire.snapshot();
    socket.emit({ type: 'render-delta', canvas: 'main', ops: [[2, 'x'], 'copy'], hash: 1 });
    expect(wire.snapshot()).toBe(before);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('a hello that names no protocol is a server from before the question: it speaks 1, and this terminal stops', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const wire = createWire({ url: URL, env: env() });
    const socket = FakeSocket.last();
    socket.serve();
    socket.emit({ type: 'hello', principal: null, catalog: { actions: [], hash: 'x' } });
    expect(String(error.mock.calls[0]?.[0])).toContain('protocol 1');
    socket.serverClose(1005);
    expect(wire.status()).toBe('incompatible');
  });
});

describe('readDocumentSnapshot', () => {
  const carrying = (snapshot: unknown): Pick<Document, 'getElementById'> => ({ getElementById: () => ({ textContent: typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot) }) as HTMLElement });
  const drawn = { frame: [{ type: 'text', value: 'page' }], trees: { main: [{ type: 'component', name: 'Row', props: { gap: 8 }, children: [{ type: 'text', value: 'row' }], ref: 'r1' }] }, principal: false };

  it('reads what the server wrote, with what it says about itself', () => {
    expect(readDocumentSnapshot(carrying(drawn))).toEqual(drawn);
    const whole = { ...drawn, seed: 'abcdef0123', path: '/docs/intro', live: false };
    expect(readDocumentSnapshot(carrying(whole))).toEqual(whole);
  });

  it.each([
    ['no snapshot at all', ''],
    ['text that is not JSON', '{"frame":['],
    ['a frame that is not a tree', { ...drawn, frame: [{ type: 'table' }] }],
    ['a canvas whose tree is not a tree', { ...drawn, trees: { main: [{ type: 'text', value: 7 }] } }],
    ['trees that are a list', { ...drawn, trees: [] }],
    ['nothing said of who it was drawn for', { frame: drawn.frame, trees: drawn.trees }],
    ['a seed that is not text', { ...drawn, seed: 7 }],
    ['a field a snapshot does not have', { ...drawn, settled: true }],
  ])('a page with %s is a page that was not drawn', (_label, snapshot) => {
    expect(readDocumentSnapshot(carrying(snapshot))).toBeUndefined();
  });
});

describe('the wire — connection status', () => {
  it('starts connecting, opens at the first frame rather than when the socket opens, closes on close — notifying subscribers each transition', () => {
    const wire = createWire({ url: URL, env: env() });
    const seen: string[] = [];
    wire.subscribe(() => seen.push(wire.status()));
    expect(wire.status()).toBe('connecting');

    FakeSocket.last().open();
    FakeSocket.last().emit({ type: 'hello', protocol: PROTOCOL, principal: null, catalog: { actions: [], hash: 'h' } });
    expect(wire.status()).toBe('connecting');

    FakeSocket.last().emit({ type: 'frame', tree: [] });
    expect(wire.status()).toBe('open');

    FakeSocket.last().serverClose(1006);
    expect(wire.status()).toBe('closed');

    vi.advanceTimersByTime(1000);
    expect(wire.status()).toBe('connecting');
    expect(seen.filter((status, i) => status !== seen[i - 1])).toEqual(['connecting', 'open', 'closed', 'connecting']);
  });

  it('dispose reads closed', () => {
    const wire = createWire({ url: URL, env: env() });
    wire.dispose();
    expect(wire.status()).toBe('closed');
  });
});

describe('the wire — frame deltas', () => {
  const render = (tree: unknown[]): string => JSON.stringify({ type: 'render', canvas: 'main', tree });

  it('advertises the capability on the url only when configured', () => {
    createWire({ url: URL, env: env() });
    expect(FakeSocket.last().url).not.toContain('delta=1');

    createWire({ url: URL, env: env(), delta: true });
    expect(FakeSocket.last().url).toContain('delta=1');

    storage.setItem('nisc.token', 'tok-1');
    createWire({ url: URL, env: env(), delta: true });
    expect(upgrade(FakeSocket.last()).token).toBe('tok-1');
    expect(FakeSocket.last().url).toContain('delta=1');
  });

  it('applies a delta against the last render and renders the rebuilt tree', () => {
    const wire = createWire({ url: URL, env: env(), delta: true });
    const socket = FakeSocket.last();
    socket.serve();
    const base = render([{ type: 'text', value: 'a long steady line of chrome' }, { type: 'text', value: '1' }]);
    socket.onmessage?.({ data: base });

    const next = render([{ type: 'text', value: 'a long steady line of chrome' }, { type: 'text', value: '2' }]);
    socket.emit({ type: 'render-delta', canvas: 'main', ops: encodeDelta(base, next), hash: frameHash(next) });

    expect(wire.snapshot().trees.get('main')).toEqual((JSON.parse(next) as { tree: unknown[] }).tree);
    expect(socket.envelopes().some((m) => m['type'] === 'resync')).toBe(false);
  });

  it('chains — the rebuilt frame becomes the next delta\'s base', () => {
    const wire = createWire({ url: URL, env: env(), delta: true });
    const socket = FakeSocket.last();
    socket.serve();
    let previous = render([{ type: 'text', value: 'chrome that never changes at all' }, { type: 'text', value: '0' }]);
    socket.onmessage?.({ data: previous });

    for (const n of ['1', '2', '3']) {
      const next = render([{ type: 'text', value: 'chrome that never changes at all' }, { type: 'text', value: n }]);
      socket.emit({ type: 'render-delta', canvas: 'main', ops: encodeDelta(previous, next), hash: frameHash(next) });
      previous = next;
    }
    expect(wire.snapshot().trees.get('main')).toEqual((JSON.parse(previous) as { tree: unknown[] }).tree);
    expect(socket.envelopes().some((m) => m['type'] === 'resync')).toBe(false);
  });

  it('asks to resync when a delta fails its checksum, and renders nothing new', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const wire = createWire({ url: URL, env: env(), delta: true });
    const socket = FakeSocket.last();
    socket.serve();
    const base = render([{ type: 'text', value: 'a long steady line of chrome' }, { type: 'text', value: '1' }]);
    socket.onmessage?.({ data: base });
    const before = wire.snapshot().trees.get('main');

    const next = render([{ type: 'text', value: 'a long steady line of chrome' }, { type: 'text', value: '2' }]);
    socket.emit({ type: 'render-delta', canvas: 'main', ops: encodeDelta(base, next), hash: frameHash(next) + 1 });

    expect(socket.envelopes().filter((m) => m['type'] === 'resync')).toHaveLength(1);
    expect(wire.snapshot().trees.get('main')).toBe(before);
  });

  it('asks to resync when a delta arrives with no base to apply it to', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const wire = createWire({ url: URL, env: env(), delta: true });
    const socket = FakeSocket.last();
    socket.serve();
    socket.emit({ type: 'render-delta', canvas: 'main', ops: [[1, render([])]], hash: frameHash(render([])) });

    expect(socket.envelopes().filter((m) => m['type'] === 'resync')).toHaveLength(1);
    expect(wire.snapshot().trees.get('main')).toBeUndefined();
  });

  it('asks to resync rather than throwing when an op runs past the base', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const wire = createWire({ url: URL, env: env(), delta: true });
    const socket = FakeSocket.last();
    socket.serve();
    socket.onmessage?.({ data: render([{ type: 'text', value: 'short' }]) });
    socket.emit({ type: 'render-delta', canvas: 'main', ops: [[0, 0, 99999]], hash: 1 });

    expect(socket.envelopes().filter((m) => m['type'] === 'resync')).toHaveLength(1);
    expect(wire.status()).toBe('open');
  });

  it('drops its bases on reconnect', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    createWire({ url: URL, env: env(), delta: true });
    const first = FakeSocket.last();
    first.serve();
    const base = render([{ type: 'text', value: 'a long steady line of chrome' }, { type: 'text', value: '1' }]);
    first.onmessage?.({ data: base });

    first.serverClose(1006);
    vi.advanceTimersByTime(60_000);
    const second = FakeSocket.last();
    expect(second).not.toBe(first);
    second.serve();

    const next = render([{ type: 'text', value: 'a long steady line of chrome' }, { type: 'text', value: '2' }]);
    second.emit({ type: 'render-delta', canvas: 'main', ops: encodeDelta(base, next), hash: frameHash(next) });
    expect(second.envelopes().filter((m) => m['type'] === 'resync')).toHaveLength(1);
  });
});

describe('browserEnv — the browser host', () => {
  const g = globalThis as unknown as { window?: unknown };
  afterEach(() => {
    delete g.window;
  });

  it('token in localStorage, url derived from location', () => {
    g.window = { localStorage: storage, location: { protocol: 'https:', host: 'app.example' } };
    const e = browserEnv();
    e.tokens.save('tok');
    expect(storage.getItem('nisc.token')).toBe('tok');
    expect(e.tokens.load()).toBe('tok');
    e.tokens.clear();
    expect(e.tokens.load()).toBeNull();
    expect(e.defaultUrl()).toBe('wss://app.example/socket');
  });

  it('says the page is back when it is shown again, restored from the back-forward cache or online again — not when it is hidden or first loads', () => {
    const target = () => {
      const on = new Map<string, (event?: unknown) => void>();
      return { on, addEventListener: (name: string, fn: (event?: unknown) => void) => void on.set(name, fn), removeEventListener: (name: string) => void on.delete(name) };
    };
    const win = target();
    const doc = { ...target(), visibilityState: 'hidden' };
    g.window = win;
    (globalThis as unknown as { document?: unknown }).document = doc;
    try {
      let back = 0;
      const stop = browserEnv().onResume?.(() => (back += 1));
      doc.on.get('visibilitychange')?.();
      win.on.get('pageshow')?.({ persisted: false });
      expect(back).toBe(0);
      doc.visibilityState = 'visible';
      doc.on.get('visibilitychange')?.();
      win.on.get('pageshow')?.({ persisted: true });
      win.on.get('online')?.();
      expect(back).toBe(3);
      stop?.();
      expect([...win.on.keys(), ...doc.on.keys()]).toEqual([]);
    } finally {
      delete (globalThis as unknown as { document?: unknown }).document;
    }
  });

  it('honours a custom tokenKey', () => {
    g.window = { localStorage: storage, location: { protocol: 'http:', host: 'x' } };
    browserEnv({ tokenKey: 'my.key' }).tokens.save('tok-2');
    expect(storage.getItem('my.key')).toBe('tok-2');
  });

  it('survives a storage-less context (private mode) without throwing', () => {
    g.window = { location: { protocol: 'http:', host: 'x' } };
    const e = browserEnv();
    expect(e.tokens.load()).toBeNull();
    e.tokens.save('t');
    e.tokens.clear();
    expect(e.tokens.held?.()).toBe(false);
  });

  describe('what the page can see of a session its browser keeps', () => {
    const d = globalThis as unknown as { document?: unknown };
    let visible = '';
    let written: string[] = [];
    beforeEach(() => {
      visible = '';
      written = [];
      d.document = {
        get cookie(): string {
          return visible;
        },
        set cookie(value: string) {
          written.push(value);
        },
      };
    });
    afterEach(() => {
      delete d.document;
    });

    it('`held` follows the flag for this key on this port, and no other', () => {
      g.window = { localStorage: storage, location: { protocol: 'http:', host: 'localhost:5173', port: '5173' } };
      const e = browserEnv();
      expect(e.tokens.held?.()).toBe(false);
      visible = 'theme=dark; nisc.token.3000.held=1; nisc.token.speaker.5173.held=1';
      expect(e.tokens.held?.()).toBe(false);
      expect(browserEnv({ tokenKey: 'nisc.token.speaker' }).tokens.held?.()).toBe(true);
      visible = 'nisc.token.5173.held=1';
      expect(e.tokens.held?.()).toBe(true);
    });

    it('a seat names itself; the default one does not', () => {
      g.window = { localStorage: storage, location: { protocol: 'https:', host: 'app.example', port: '' } };
      expect(browserEnv().tokens.key).toBeUndefined();
      expect(browserEnv({ tokenKey: 'nisc.token.speaker' }).tokens.key).toBe('nisc.token.speaker');
    });

    it('writes the token to no cookie — `cookie: true` no longer keeps a copy script can read', () => {
      g.window = { localStorage: storage, location: { protocol: 'https:', host: 'app.example', port: '' } };
      const e = browserEnv({ cookie: true });
      e.tokens.save('tok');
      e.tokens.load();
      expect(written).toEqual([]);
      e.tokens.clear();
      expect(storage.getItem('nisc.token')).toBeNull();
      expect(written).toEqual(['nisc.token=; Path=/; Max-Age=0; SameSite=Lax; Secure']);
    });
  });
});

describe('the wire — protocol', () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('says which protocol it speaks on every upgrade', () => {
    createWire({ url: URL, env: env() });
    expect(FakeSocket.last().url).toContain(`protocol=${PROTOCOL}`);
  });

  it('a protocol-mismatch close is terminal: status incompatible, no reconnect', () => {
    const wire = createWire({ url: URL, env: env() });
    FakeSocket.last().serverClose(CLOSE_PROTOCOL_MISMATCH);
    expect(wire.status()).toBe('incompatible');
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('refuses a server older than it can speak to, then stops', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const wire = createWire({ url: URL, env: env() });
    const sock = FakeSocket.last();
    sock.serve();
    sock.emit({ type: 'hello', protocol: 0, principal: null, catalog: { actions: [], hash: 'x' } });
    expect(sock.closed).toBe(true);
    expect(String(error.mock.calls[0]?.[0])).toContain('protocol 0');
    sock.serverClose(1005);
    expect(wire.status()).toBe('incompatible');
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('a reset out of incompatible that reaches a server it can speak to is a connection like any other: a drop is retried', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const hello = { type: 'hello', principal: null, catalog: { actions: [], hash: 'x' } };
    const wire = createWire({ url: URL, env: env() });
    FakeSocket.last().serve();
    FakeSocket.last().emit({ ...hello, protocol: 0 });
    FakeSocket.last().serverClose(1005);
    expect(wire.status()).toBe('incompatible');

    wire.reset();
    FakeSocket.last().serve();
    FakeSocket.last().emit({ ...hello, protocol: PROTOCOL });
    expect(wire.status()).toBe('open');

    FakeSocket.last().serverClose(1006);
    expect(wire.status()).toBe('closed');
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(3);
    expect(wire.status()).toBe('connecting');
  });
});

describe('the wire — on a host whose browser keeps the session', () => {
  let kept = false;
  const host = (key?: string): WireEnv => {
    const plain = env();
    return { ...plain, tokens: { ...plain.tokens, held: () => kept, ...(key !== undefined ? { key } : {}) } };
  };
  const hello = { type: 'hello', protocol: PROTOCOL, principal: 'usr_1', catalog: { actions: [], hash: 'h' } };
  beforeEach(() => {
    kept = false;
  });

  it('a token left in storage is offered once, and let go of when the browser keeps the session', () => {
    storage.setItem('nisc.token', 'tok-1');
    createWire({ url: URL, env: host() });
    expect(upgrade(FakeSocket.last()).token).toBe('tok-1');
    kept = true;
    FakeSocket.last().serve();
    FakeSocket.last().emit(hello);
    expect(storage.getItem('nisc.token')).toBeNull();
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(upgrade(FakeSocket.last()).token).toBeNull();
  });

  it('a token it is handed at sign-in is offered, and never stored', () => {
    createWire({ url: URL, env: host() });
    FakeSocket.last().serve();
    FakeSocket.last().emit({ type: 'session', token: 'granted-1' });
    expect(upgrade(FakeSocket.last()).token).toBe('granted-1');
    expect(storage.getItem('nisc.token')).toBeNull();
    kept = true;
    FakeSocket.last().serve();
    FakeSocket.last().emit(hello);
    expect(storage.getItem('nisc.token')).toBeNull();
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(60_000);
    expect(upgrade(FakeSocket.last()).token).toBeNull();
  });

  it('…unless the browser does not keep it (another origin, cookies refused): then it is stored, as it always was', () => {
    createWire({ url: URL, env: host() });
    FakeSocket.last().serve();
    FakeSocket.last().emit({ type: 'session', token: 'granted-1' });
    FakeSocket.last().serve();
    FakeSocket.last().emit(hello);
    expect(storage.getItem('nisc.token')).toBe('granted-1');
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(60_000);
    expect(upgrade(FakeSocket.last()).token).toBe('granted-1');
  });

  it('signed out, it says it is leaving until an upgrade is answered', () => {
    kept = true;
    createWire({ url: URL, env: host() });
    FakeSocket.last().serve();
    FakeSocket.last().emit(hello);
    expect(FakeSocket.last().url).not.toContain('leave');
    FakeSocket.last().serverClose(CLOSE_SIGNED_OUT);
    expect(FakeSocket.last().url).toContain('leave=1');
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.last().url).toContain('leave=1');
    FakeSocket.last().serve();
    FakeSocket.last().emit({ ...hello, principal: null });
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.last().url).not.toContain('leave');
  });

  it('a token that was refused is dropped without leaving: whatever the browser keeps still speaks', () => {
    storage.setItem('nisc.token', 'stale');
    createWire({ url: URL, env: host() });
    FakeSocket.last().serverClose(CLOSE_INVALID_TOKEN);
    expect(storage.getItem('nisc.token')).toBeNull();
    expect(upgrade(FakeSocket.last()).token).toBeNull();
    expect(FakeSocket.last().url).not.toContain('leave');
  });

  it('a seat names itself in the address, so the server reads that seat’s cookie', () => {
    createWire({ url: URL, env: host('nisc.token.speaker') });
    expect(new globalThis.URL(FakeSocket.last().url).searchParams.get('key')).toBe('nisc.token.speaker');
    createWire({ url: URL, env: host() });
    expect(FakeSocket.last().url).not.toContain('key=');
  });

  it('starts from a page drawn for somebody when the browser keeps the session, though the page carries no token', () => {
    const drawn = { frame: [{ type: 'text' as const, value: 'her home' }], trees: {}, principal: true };
    expect(createWire({ url: URL, env: host(), initial: drawn }).snapshot().frame).toEqual([]);
    kept = true;
    expect(createWire({ url: URL, env: host(), initial: drawn }).snapshot().frame).toEqual(drawn.frame);
  });

  it('a sign-in handed to it sealed is offered back as it is — no token, nothing stored — until an upgrade is answered', () => {
    createWire({ url: URL, env: host() });
    expect(FakeSocket.last().url).toContain('sealed=1');
    FakeSocket.last().serve();
    FakeSocket.last().emit({ type: 'session', sealed: 'c2VhbGVk' });
    expect(FakeSocket.instances).toHaveLength(2);
    expect(FakeSocket.last().offered).toEqual(['nisc', 'nisc.sealed.c2VhbGVk']);
    expect(upgrade(FakeSocket.last()).token).toBeNull();
    expect(storage.getItem('nisc.token')).toBeNull();
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.last().offered).toEqual(['nisc', 'nisc.sealed.c2VhbGVk']);
    kept = true;
    FakeSocket.last().serve();
    FakeSocket.last().emit(hello);
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.last().offered).toEqual(['nisc']);
    expect(storage.getItem('nisc.token')).toBeNull();
  });

  it('a sealed sign-in that is refused is not offered again', () => {
    createWire({ url: URL, env: host() });
    FakeSocket.last().serve();
    FakeSocket.last().emit({ type: 'session', sealed: 'c2VhbGVk' });
    expect(FakeSocket.last().offered).toEqual(['nisc', 'nisc.sealed.c2VhbGVk']);
    FakeSocket.last().serverClose(CLOSE_INVALID_TOKEN);
    expect(FakeSocket.last().offered).toEqual(['nisc']);
    const sockets = FakeSocket.instances.length;
    FakeSocket.last().serve();
    FakeSocket.last().emit({ ...hello, principal: null });
    expect(FakeSocket.instances).toHaveLength(sockets);
  });

  it('a host that keeps its own token does not ask to be handed one sealed', () => {
    createWire({ url: URL, env: env() });
    expect(FakeSocket.last().url).not.toContain('sealed');
  });

  it('told its browser does not keep the seal, it stops asking — and the next sign-in reaches it as a token', () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    createWire({ url: URL, env: host() });
    FakeSocket.last().serve();
    FakeSocket.last().emit({ type: 'error', code: 'seal_not_kept', message: 'not kept' });
    FakeSocket.last().emit({ ...hello, principal: null });
    FakeSocket.last().serverClose(1006);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.last().url).not.toContain('sealed');
    expect(warned).toHaveBeenCalled();
  });
});

describe('the wire — a press made while it cannot send', () => {
  const row = (value: string) => [{ type: 'text' as const, value }];
  const press = { type: 'ui:click', ref: 'save' } as never;
  const drawn = { frame: [], trees: { main: row('page'), side: row('menu') }, principal: false };
  const events = (socket: FakeSocket) => socket.envelopes().filter((e) => e['type'] === 'event');

  it('pressed on the page the server drew, it is sent once that canvas comes back as it was', () => {
    const wire = createWire({ url: URL, env: env(), initial: drawn });
    wire.dispatch('main', press);
    const socket = FakeSocket.last();
    socket.serve();
    expect(events(socket)).toEqual([]);
    socket.emit({ type: 'render', canvas: 'main', tree: row('page') });
    expect(events(socket)).toEqual([{ type: 'event', canvas: 'main', event: press }]);
    expect(wire.droppedEvents()).toBe(0);
  });

  it('is dropped, and counted, when its canvas comes back changed', () => {
    const wire = createWire({ url: URL, env: env(), initial: drawn });
    let ticks = 0;
    wire.dispatch('main', press);
    wire.subscribe(() => (ticks += 1));
    const socket = FakeSocket.last();
    socket.serve();
    const before = ticks;
    socket.emit({ type: 'render', canvas: 'main', tree: row('moved on') });
    expect(events(socket)).toEqual([]);
    expect(wire.droppedEvents()).toBe(1);
    expect(ticks).toBeGreaterThan(before);
  });

  it('is dropped when its canvas has not come back five seconds after it was pressed', () => {
    const wire = createWire({ url: URL, env: env(), initial: drawn });
    wire.dispatch('main', press);
    vi.advanceTimersByTime(4999);
    expect(wire.droppedEvents()).toBe(0);
    vi.advanceTimersByTime(1);
    expect(wire.droppedEvents()).toBe(1);
    const socket = FakeSocket.last();
    socket.serve();
    socket.emit({ type: 'render', canvas: 'main', tree: row('page') });
    expect(events(socket)).toEqual([]);
  });

  it('several go in the order they were pressed, once every canvas they name is back — and one moved canvas drops them all', () => {
    const sent = createWire({ url: URL, env: env(), initial: drawn });
    sent.dispatch('main', { type: 'ui:click', ref: 'a' } as never);
    sent.dispatch('side', { type: 'ui:click', ref: 'b' } as never);
    const first = FakeSocket.last();
    first.serve();
    first.emit({ type: 'render', canvas: 'side', tree: row('menu') });
    expect(events(first)).toEqual([]);
    first.emit({ type: 'render', canvas: 'main', tree: row('page') });
    expect(events(first).map((e) => (e['event'] as { ref: string }).ref)).toEqual(['a', 'b']);

    const dropped = createWire({ url: URL, env: env(), initial: drawn });
    dropped.dispatch('main', { type: 'ui:click', ref: 'a' } as never);
    dropped.dispatch('side', { type: 'ui:click', ref: 'b' } as never);
    const second = FakeSocket.last();
    second.serve();
    second.emit({ type: 'render', canvas: 'main', tree: row('page') });
    second.emit({ type: 'render', canvas: 'side', tree: row('another menu') });
    expect(events(second)).toEqual([]);
    expect(dropped.droppedEvents()).toBe(2);
  });

  it('pressed while the socket is open but before its frame, it waits for the screen too', () => {
    const wire = createWire({ url: URL, env: env(), initial: drawn });
    const socket = FakeSocket.last();
    socket.open();
    wire.dispatch('main', press);
    expect(events(socket)).toEqual([]);
    socket.emit({ type: 'frame', tree: [] });
    socket.emit({ type: 'render', canvas: 'main', tree: row('page') });
    expect(events(socket)).toHaveLength(1);
  });

  it('pressed across a drop and a reconnect, it reaches the new socket', () => {
    const wire = createWire({ url: URL, env: env() });
    const first = FakeSocket.last();
    first.serve();
    first.emit({ type: 'render', canvas: 'main', tree: row('home') });
    first.serverClose(1006);
    wire.dispatch('main', press);
    vi.advanceTimersByTime(1000);
    const second = FakeSocket.last();
    expect(second).not.toBe(first);
    second.serve();
    second.emit({ type: 'render', canvas: 'main', tree: row('home') });
    expect(events(first)).toEqual([]);
    expect(events(second)).toEqual([{ type: 'event', canvas: 'main', event: press }]);
  });

  it('kept presses on a canvas that never comes back do not keep a press on the screen that did from being sent: they are dropped, and it is sent', () => {
    const wire = createWire({ url: URL, env: env(), initial: drawn });
    wire.dispatch('main', { type: 'ui:click', ref: 'old' } as never);
    const socket = FakeSocket.last();
    socket.serve();
    socket.emit({ type: 'render', canvas: 'side', tree: row('menu') });
    wire.dispatch('side', { type: 'ui:click', ref: 'new' } as never);
    expect(events(socket).map((e) => (e['event'] as { ref: string }).ref)).toEqual(['new']);
    expect(wire.droppedEvents()).toBe(1);
  });

  it('a sign-in drops what was pressed on the screen before it', () => {
    const wire = createWire({ url: URL, env: env(), initial: drawn });
    wire.dispatch('main', press);
    FakeSocket.last().open();
    FakeSocket.last().emit({ type: 'session', token: 'granted-1' });
    expect(wire.droppedEvents()).toBe(1);
  });
});

describe('the wire — a drawn page that connects on the first press', () => {
  const row = (value: string) => [{ type: 'text' as const, value }];
  const press = (ref: string) => ({ type: 'ui:click', ref }) as never;
  const drawn = { frame: row('frame'), trees: { main: row('page'), side: row('menu') }, principal: false, live: true, seed: 'abcdef0123', path: '/week', connect: 'press' as const };
  const events = (socket: FakeSocket) => socket.envelopes().filter((e) => e['type'] === 'event');
  const open = () => createWire({ url: URL, env: env(), initial: drawn });

  it('opens no socket until it is pressed, then names the seed and path it was drawn with', () => {
    const wire = open();
    vi.advanceTimersByTime(600_000);
    wire.publish('news');
    wire.back();
    expect(wire.status()).toBe('static');
    expect(FakeSocket.instances).toHaveLength(0);
    wire.dispatch('main', press('next'));
    expect(wire.status()).toBe('connecting');
    expect(FakeSocket.instances).toHaveLength(1);
    expect(FakeSocket.last().url).toContain('seed=abcdef0123');
    expect(FakeSocket.last().url).toContain('path=%2Fweek');
  });

  it('sends that press, and the ones after it, in order, once its canvas is back as it was drawn', () => {
    const wire = open();
    wire.dispatch('main', press('next'));
    wire.dispatch('main', press('again'));
    const socket = FakeSocket.last();
    socket.serve();
    socket.emit({ type: 'render', canvas: 'side', tree: row('another menu') });
    expect(events(socket)).toEqual([]);
    socket.emit({ type: 'render', canvas: 'main', tree: row('page') });
    expect(events(socket).map((e) => e['event'])).toEqual([press('next'), press('again')]);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('names the seed again where the first connection was never served, so the press is still for the same screen', () => {
    const wire = open();
    wire.dispatch('main', press('next'));
    FakeSocket.last().serverClose(CLOSE_AT_CAPACITY);
    vi.advanceTimersByTime(2000);
    const socket = FakeSocket.last();
    expect(FakeSocket.instances).toHaveLength(2);
    expect(socket.url).toContain('seed=abcdef0123');
    socket.serve();
    socket.emit({ type: 'render', canvas: 'main', tree: row('page') });
    expect(events(socket).map((e) => e['event'])).toEqual([press('next')]);
    socket.serverClose(1006);
    vi.advanceTimersByTime(2000);
    expect(FakeSocket.last().url).not.toContain('seed=');
  });

  it('a screen that comes back as it was drawn draws nothing, and what changes after it is drawn', () => {
    const wire = open();
    wire.dispatch('main', press('next'));
    const before = wire.snapshot();
    const socket = FakeSocket.last();
    socket.open();
    socket.emit({ type: 'frame', tree: row('frame') });
    socket.emit({ type: 'render', canvas: 'main', tree: row('page') });
    expect(wire.snapshot()).toBe(before);
    socket.emit({ type: 'render', canvas: 'main', tree: row('next') });
    expect(wire.snapshot().trees.get('main')).toEqual(row('next'));
    socket.emit({ type: 'render', canvas: 'main', tree: row('page') });
    expect(wire.snapshot().trees.get('main')).toEqual(row('page'));
  });

  it('connects when the page comes back to the screen, as what it shows may be old by then', () => {
    open();
    pageComesBack();
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('a page with nothing left to happen does neither', () => {
    const wire = createWire({ url: URL, env: env(), initial: { ...drawn, live: false, connect: undefined } });
    wire.dispatch('main', press('next'));
    pageComesBack();
    expect(FakeSocket.instances).toHaveLength(0);
  });
});

describe('the wire — when the page comes back', () => {
  it('a closed connection is made again at once, not after the backoff', () => {
    createWire({ url: URL, env: env() });
    FakeSocket.last().serverClose(1006);
    expect(FakeSocket.instances).toHaveLength(1);
    pageComesBack();
    expect(FakeSocket.instances).toHaveLength(2);
  });

  const home = [{ type: 'text' as const, value: 'home' }];
  const save = { type: 'ui:click', ref: 'save' } as never;
  const events = (socket: FakeSocket) => socket.envelopes().filter((e) => e['type'] === 'event');
  const servedHome = (): { wire: ReturnType<typeof createWire>; socket: FakeSocket } => {
    const wire = createWire({ url: URL, env: env() });
    const socket = FakeSocket.last();
    socket.serve();
    socket.emit({ type: 'render', canvas: 'main', tree: home });
    return { wire, socket };
  };

  it('an open one is asked for the screen again and stays open; one that answers keeps its socket', () => {
    const { wire, socket } = servedHome();
    const seen: string[] = [];
    wire.subscribe(() => seen.push(wire.status()));
    pageComesBack();
    expect(socket.envelopes()).toEqual([{ type: 'resync' }]);
    expect(wire.status()).toBe('open');
    socket.emit({ type: 'frame', tree: [] });
    vi.advanceTimersByTime(10_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(seen.filter((status) => status !== 'open')).toEqual([]);
  });

  it('a press made before the answer is sent once its canvas comes back as it was, and dropped if it moved', () => {
    const same = servedHome();
    pageComesBack();
    same.wire.dispatch('main', save);
    expect(events(same.socket)).toEqual([]);
    same.socket.emit({ type: 'frame', tree: [] });
    same.socket.emit({ type: 'render', canvas: 'main', tree: home });
    expect(events(same.socket)).toEqual([{ type: 'event', canvas: 'main', event: save }]);

    const moved = servedHome();
    pageComesBack();
    moved.wire.dispatch('main', save);
    moved.socket.emit({ type: 'frame', tree: [] });
    moved.socket.emit({ type: 'render', canvas: 'main', tree: [{ type: 'text', value: 'elsewhere' }] });
    expect(events(moved.socket)).toEqual([]);
    expect(moved.wire.droppedEvents()).toBe(1);
  });

  it('a reset pressed before the answer is a reset, not a new connection', () => {
    const { wire, socket } = servedHome();
    pageComesBack();
    wire.reset();
    expect(socket.envelopes()).toEqual([{ type: 'resync' }, { type: 'reset' }]);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('a close heard while it waits for the answer is made again at once, not after the backoff', () => {
    const { socket } = servedHome();
    pageComesBack();
    socket.serverClose(1006);
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('an open one that answers nothing within two seconds is replaced, and a press made meanwhile reaches the new one', () => {
    const wire = createWire({ url: URL, env: env() });
    const dead = FakeSocket.last();
    dead.serve();
    dead.emit({ type: 'render', canvas: 'main', tree: [{ type: 'text', value: 'home' }] });
    pageComesBack();
    wire.dispatch('main', { type: 'ui:click', ref: 'save' } as never);
    vi.advanceTimersByTime(1999);
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(dead.closed).toBe(true);
    const fresh = FakeSocket.last();
    fresh.serve();
    fresh.emit({ type: 'render', canvas: 'main', tree: [{ type: 'text', value: 'home' }] });
    expect(dead.envelopes()).toEqual([{ type: 'resync' }]);
    expect(fresh.envelopes()).toEqual([{ type: 'event', canvas: 'main', event: { type: 'ui:click', ref: 'save' } }]);
  });

  it('a connection still being made is left to finish, and a disposed wire is told nothing', () => {
    const wire = createWire({ url: URL, env: env() });
    pageComesBack();
    expect(FakeSocket.instances).toHaveLength(1);
    wire.dispose();
    expect(resumers).toEqual([]);
  });
});

describe('the wire — a screen sent again', () => {
  const row = (value: string) => [{ type: 'text' as const, value }];

  it('the same frame or canvas, sent again, draws nothing and tells nobody — across a reconnect too', () => {
    const wire = createWire({ url: URL, env: env() });
    const first = FakeSocket.last();
    first.serve();
    first.emit({ type: 'render', canvas: 'main', tree: row('home') });
    let ticks = 0;
    wire.subscribe(() => (ticks += 1));
    const before = wire.snapshot();
    first.emit({ type: 'frame', tree: [] });
    first.emit({ type: 'render', canvas: 'main', tree: row('home') });
    expect(ticks).toBe(0);
    first.serverClose(1006);
    vi.advanceTimersByTime(1000);
    const second = FakeSocket.last();
    second.serve();
    second.emit({ type: 'render', canvas: 'main', tree: row('home') });
    expect(wire.snapshot().trees).toBe(before.trees);
    expect(wire.snapshot().frame).toBe(before.frame);
    second.emit({ type: 'render', canvas: 'main', tree: row('elsewhere') });
    expect(wire.snapshot().trees.get('main')).toEqual(row('elsewhere'));
  });

  it('after a reconnect that drew nothing, the next delta still applies', () => {
    const render = (tree: unknown[]): string => JSON.stringify({ type: 'render', canvas: 'main', tree });
    const wire = createWire({ url: URL, env: env(), delta: true });
    const first = FakeSocket.last();
    first.serve();
    first.emit({ type: 'render', canvas: 'main', tree: row('home') });
    first.serverClose(1006);
    vi.advanceTimersByTime(1000);
    const second = FakeSocket.last();
    second.serve();
    second.emit({ type: 'render', canvas: 'main', tree: row('home') });
    second.emit({ type: 'render-delta', canvas: 'main', ops: encodeDelta(render(row('home')), render(row('next'))), hash: frameHash(render(row('next'))) });
    expect(wire.snapshot().trees.get('main')).toEqual(row('next'));
    expect(second.envelopes()).toEqual([]);
  });

  it('after a sign-in blanks the screen, the same canvas is drawn again', () => {
    const wire = createWire({ url: URL, env: env() });
    FakeSocket.last().serve();
    FakeSocket.last().emit({ type: 'render', canvas: 'main', tree: row('home') });
    FakeSocket.last().emit({ type: 'session', token: 'granted-1' });
    expect(wire.snapshot().trees.get('main')).toBeUndefined();
    FakeSocket.last().serve();
    FakeSocket.last().emit({ type: 'render', canvas: 'main', tree: row('home') });
    expect(wire.snapshot().trees.get('main')).toEqual(row('home'));
  });
});

describe('the wire — a socket that has gone quiet', () => {
  const home = [{ type: 'text' as const, value: 'home' }];
  const pings = (socket: FakeSocket) => socket.envelopes().filter((e) => e['type'] === 'ping');
  const quietSocket = (): { wire: ReturnType<typeof createWire>; socket: FakeSocket } => {
    const wire = createWire({ url: URL, env: env() });
    const socket = FakeSocket.last();
    socket.serve();
    socket.emit({ type: 'render', canvas: 'main', tree: home });
    return { wire, socket };
  };

  it('after 25 seconds of hearing nothing it is pinged; one that answers is kept, and pinged again 25 seconds later', () => {
    const { socket } = quietSocket();
    vi.advanceTimersByTime(24_999);
    expect(pings(socket)).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(pings(socket)).toHaveLength(1);
    socket.emit({ type: 'pong' });
    vi.advanceTimersByTime(24_999);
    expect(pings(socket)).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(pings(socket)).toHaveLength(2);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('anything heard counts: a socket the server keeps talking on is never pinged', () => {
    const { socket } = quietSocket();
    for (let i = 0; i < 10; i += 1) {
      vi.advanceTimersByTime(20_000);
      socket.emit({ type: 'render', canvas: 'main', tree: [{ type: 'text', value: `slide ${i}` }] });
    }
    expect(pings(socket)).toHaveLength(0);
  });

  it('a server from before ping answers invalid_message, and that is an answer: the socket is kept', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { socket } = quietSocket();
    vi.advanceTimersByTime(25_000);
    socket.emit({ type: 'error', code: 'invalid_message', message: 'Not a message of protocol 3.' });
    vi.advanceTimersByTime(20_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('one that answers nothing within 10 seconds is replaced', () => {
    const { socket } = quietSocket();
    vi.advanceTimersByTime(25_000 + 9_999);
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(socket.closed).toBe(true);
  });

  it('while its answer is on its way the wire is as it was: presses, backs and publishes are sent', () => {
    const { wire, socket } = quietSocket();
    vi.advanceTimersByTime(25_000);
    wire.dispatch('main', { type: 'ui:click', ref: 'save' } as never);
    wire.back();
    wire.publish('refresh');
    expect(socket.envelopes().map((e) => e['type'])).toEqual(['ping', 'event', 'back', 'publish']);
  });

  it('a close heard while it waits for the answer is made again at once, not after the backoff', () => {
    const { socket } = quietSocket();
    vi.advanceTimersByTime(25_000);
    socket.serverClose(1006);
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('a hidden page is not pinged; once it is on screen again, it is', () => {
    const { socket } = quietSocket();
    pageVisible = false;
    vi.advanceTimersByTime(120_000);
    expect(pings(socket)).toHaveLength(0);
    pageVisible = true;
    vi.advanceTimersByTime(25_000);
    expect(pings(socket)).toHaveLength(1);
  });
});
