import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VexLive } from '@niscorp/vex';
import type { FetchFn } from '@niscorp/nova';
import { createWireFollower } from '../src/data/writes';
import type { LiveRead } from '../src/data';
import type { NiscApp } from '../src/manifest';
import { hostConfig, standHost } from './shell-host-double';
import type { HostSetup } from './shell-host-double';

const MINUTE = 60_000;

const roster = {
  id: 'roster',
  data: { rows: 'nothing yet', typed: '', said: '' },
  layout: { component: 'Text', children: 'rows {{$.rows}}, typed {{$.typed}}, said {{$.said}}' },
  endpoints: { load: { url: '/api/vex', method: 'POST', target: 'rows' } },
  lifecycle: { mount: [{ call: 'load' }] },
  triggers: [
    { event: 'ui:click', ref: 'type', do: [{ set: 'typed', value: 'a letter' }] },
    { message: 'nudge', do: [{ set: 'said', value: '{{$.said}}{{@event.payload}} at {{$.rows}};' }] },
  ],
};

const app = {
  charter: { public: ['roster'] },
  assignments: {},
  actions: { roster },
  shell: { canvases: [{ id: 'main', initial: 'roster' }] },
} as unknown as NiscApp;

// One live read, answered from `now.answer`. `write` is a write that changes it.
const studio = () => {
  const now: { answer: string; status: number; away: boolean; held?: Promise<void>; buildMs?: number } = { answer: 'Ada', status: 200, away: false };
  const following = new Set<VexLive>();
  let asked = 0;
  const wire =
    (_token: string | null, reads: Set<LiveRead> = new Set()): FetchFn =>
    async (_url, init) => {
      const follower = createWireFollower({
        signal: init?.signal ?? new AbortController().signal,
        reads,
        request: async (live) => {
          asked += 1;
          await now.held;
          if (now.status !== 200) return Response.json({}, { status: now.status });
          following.add(live);
          live.signal.addEventListener('abort', () => following.delete(live));
          live.onFollow?.();
          return Response.json(now.answer);
        },
        resultOf: (response) => response.json(),
      });
      const response = await follower.ask();
      if (!response.ok) return { ok: false, status: response.status, json: async () => ({}), text: async () => '{}' };
      const body: unknown = await response.json();
      follower.handedOver(body);
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), onChange: follower.onChange };
    };
  const write = (answer: string): void => {
    now.answer = answer;
    for (const live of following) live.onChange({ result: answer, meta: { cache: { hit: true }, context: {} } });
  };
  const ctx: HostSetup = {
    app,
    resolve: async () => {
      if (now.buildMs !== undefined) await new Promise((done) => setTimeout(done, now.buildMs));
      if (now.away) throw new Error('the database is away');
      return { roles: ['public'], scope: {}, catalog: { ids: ['roster'], hash: 'h' }, variants: new Map() };
    },
    wire,
    endpointTimeoutMs: 5_000,
  };
  return { host: standHost(hostConfig(ctx)), now, following, write, asked: () => asked };
};

const connection = () => {
  const sent: string[] = [];
  return { sent, send: (text: string) => void sent.push(text), close: () => {}, onMessage: () => {}, onClose: () => {} };
};

const settled = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

const leftAlone = async () => {
  const one = studio();
  const session = await one.host.session('t', 'usr_1');
  await settled();
  const first = connection();
  session.attach(first);
  session.dispatch('main', { type: 'ui:click', ref: 'type' });
  await settled();
  session.detach(first);
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  return { ...one, session };
};

const arrive = async (host: ReturnType<typeof studio>['host']) => {
  const session = await host.session('t', 'usr_1');
  const arrived = connection();
  session.attach(arrived);
  return { session, sent: arrived.sent };
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a shell nobody is connected to', () => {
  it('stops asking a minute after the last connection, and not before', async () => {
    const { host, following, session } = await leftAlone();
    expect(following.size).toBe(0);
    const back = connection();
    (await host.session('t', 'usr_1')).attach(back);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(following.size).toBe(1);
    session.detach(back);
    await vi.advanceTimersByTimeAsync(MINUTE - 1_000);
    expect(following.size).toBe(1);
    host.stop();
  });

  it('shows whoever comes back what is true now, in the first frame, with what they had typed', async () => {
    const { host, write } = await leftAlone();
    write('Ben');
    const { sent } = await arrive(host);
    expect(sent.join()).toContain('rows Ben, typed a letter');
    expect(sent.join()).not.toContain('Ada');
    host.stop();
  });

  it('is followed again by then: a later write arrives', async () => {
    const { host, write } = await leftAlone();
    const { sent } = await arrive(host);
    write('Cleo');
    await settled();
    expect(sent.at(-1)).toContain('rows Cleo');
    host.stop();
  });

  it('is asked again before a page is drawn from it', async () => {
    const { host, write } = await leftAlone();
    write('Ben');
    const drawing = host.snapshot('t', 'usr_1');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(JSON.stringify((await drawing).trees)).toContain('rows Ben');
    host.stop();
  });

  it('is woken once for two who arrive together, and both wait for it', async () => {
    const { host, now, asked } = await leftAlone();
    const before = asked();
    let release = (): void => {};
    now.held = new Promise((resolve) => (release = resolve));
    now.answer = 'Ben';
    const both = Promise.all([arrive(host), arrive(host)]);
    await settled();
    release();
    for (const { sent } of await both) expect(sent.join()).toContain('rows Ben');
    expect(asked() - before).toBe(1);
    host.stop();
  });

  it('is built again where its reads are refused', async () => {
    const { host, now, session } = await leftAlone();
    const before = session.shell;
    now.status = 403;
    const { session: after, sent } = await arrive(host);
    expect(after.shell).not.toBe(before);
    expect(sent.join()).not.toContain('Ada');
    expect(host.list()).toHaveLength(1);
    host.stop();
  });

  it.each([
    ['refused', 403],
    ['never answered', 0],
  ])('is built again once for whoever arrives meanwhile, its reads %s: what the first typed stays', async (_why, status) => {
    const { host, now } = await leftAlone();
    now.buildMs = 1_000;
    if (status === 0) now.held = new Promise(() => {});
    else now.status = status;
    const first = arrive(host);
    await vi.advanceTimersByTimeAsync(status === 0 ? 5_500 : 500);
    const second = arrive(host);
    await settled();
    now.status = 200;
    now.held = Promise.resolve();
    await vi.advanceTimersByTimeAsync(500);
    const { session } = await first;
    const { shell } = session;
    session.dispatch('main', { type: 'ui:click', ref: 'type' });
    await vi.advanceTimersByTimeAsync(1);
    expect((await second).sent.join()).toContain('rows ');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(session.shell).toBe(shell);
    expect((await second).sent.at(-1)).toContain('typed a letter');
    host.stop();
  });

  it('refuses whoever comes back while the database is away, and shows the next what is true then', async () => {
    const { host, now, session } = await leftAlone();
    const before = session.shell;
    now.status = 500;
    now.away = true;
    await expect(host.session('t', 'usr_1')).rejects.toThrow('could not be read again');
    now.status = 200;
    now.away = false;
    now.answer = 'Ben';
    const { session: after, sent } = await arrive(host);
    expect(after.shell).toBe(before);
    expect(sent.join()).toContain('rows Ben, typed a letter');
    host.stop();
  });

  it('is asked all of it again after a wake that was never answered', async () => {
    const { host, now, following, write } = await leftAlone();
    now.held = new Promise(() => {});
    host.deliver('usr_1', 'nudge', 'one');
    await vi.advanceTimersByTimeAsync(6_000);
    now.held = Promise.resolve();
    now.answer = 'Ben';
    const { sent } = await arrive(host);
    expect(sent.join()).toContain('rows Ben');
    expect(sent.join()).not.toContain('rows Ada');
    expect(following.size).toBe(1);
    write('Cleo');
    await settled();
    expect(sent.at(-1)).toContain('rows Cleo');
    host.stop();
  });

  it('is waited for no longer than a build may take', async () => {
    const { host, now, session } = await leftAlone();
    const before = session.shell;
    now.held = new Promise(() => {});
    const arriving = arrive(host);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await arriving).session.shell).not.toBe(before);
    host.stop();
  });

  it('hears what it is told after it has read again, in order', async () => {
    const { host, now } = await leftAlone();
    now.answer = 'Ben';
    expect(host.deliver('usr_1', 'nudge', 'one')).toBe(true);
    expect(host.deliver('usr_1', 'nudge', 'two')).toBe(true);
    await settled();
    const { sent } = await arrive(host);
    expect(sent.join()).toContain('said one at Ben;two at Ben;');
    host.stop();
  });

  it('is still disposed once it has been idle long enough, woken or not', async () => {
    const { host } = await leftAlone();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    host.deliver('usr_1', 'nudge', 'one');
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(host.list()).toHaveLength(0);
    host.stop();
  });
});
