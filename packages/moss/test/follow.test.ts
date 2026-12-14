import { describe, it, expect } from 'vitest';
import type { QueryResponse, VexLive } from '@niscorp/vex';
import type { FetchFn } from '@niscorp/nova';
import { createWireFollower } from '../src/data/writes';
import type { LiveRead } from '../src/data/writes';
import { hostConfig, standHost } from './shell-host-double';
import type { HostSetup } from './shell-host-double';
import type { NiscApp } from '../src/manifest';
import type { Connection } from '../src/socket';
import { turn } from './turn';

const tick = turn;
const answer = (result: unknown): QueryResponse => ({ result: result as QueryResponse['result'], meta: { cache: { hit: true }, context: {} } });

type Read = { answered: unknown; refused?: true };

// What vex does with a live read: it answers, and says that it follows.
const serving = (read: Read, reads: Set<LiveRead> = new Set(), signal = new AbortController().signal) => {
  const asked: VexLive[] = [];
  const follower = createWireFollower({
    signal,
    reads,
    request: (live) => {
      asked.push(live);
      live.onFollow?.();
      return Response.json(read.answered, { status: read.refused === true ? 403 : 200 });
    },
    resultOf: (response) => response.json(),
  });
  return { follower, reads, latest: () => asked.at(-1), timesAsked: () => asked.length };
};

const opened = async (read: Read, signal?: AbortSignal) => {
  const served = serving(read, new Set(), signal);
  const bodies: unknown[] = [];
  served.follower.handedOver(await (await served.follower.ask()).json());
  const stop = served.follower.onChange((body) => bodies.push(body));
  await tick();
  return { ...served, bodies, stop };
};

describe('wire follower', () => {
  it('passes later answers to the subscriber', async () => {
    const { bodies, latest } = await opened({ answered: ['a'] });
    latest()?.onChange(answer(['b']));
    expect(bodies).toEqual([['b']]);
  });

  it('keeps an answer that changed before anybody subscribed, and hands it over', async () => {
    const { follower, latest } = serving({ answered: [] });
    await follower.ask();
    latest()?.onChange(answer(['early']));
    const bodies: unknown[] = [];
    follower.onChange((body) => bodies.push(body));
    expect(bodies).toEqual([['early']]);
  });

  it('ends when the call is aborted', async () => {
    const call = new AbortController();
    const { latest, reads } = await opened({ answered: [] }, call.signal);
    expect(reads.size).toBe(1);
    call.abort();
    expect(latest()?.signal.aborted).toBe(true);
    expect(reads.size).toBe(0);
  });

  it('ends when the last subscriber leaves', async () => {
    const { latest, stop, reads } = await opened({ answered: [] });
    expect(latest()?.signal.aborted).toBe(false);
    stop();
    expect(latest()?.signal.aborted).toBe(true);
    expect(reads.size).toBe(0);
  });

  it('ends when the response was handed over and nobody took it up', async () => {
    const { follower, latest } = serving({ answered: [] });
    await follower.ask();
    follower.handedOver([]);
    await tick();
    expect(latest()?.signal.aborted).toBe(true);
  });
});

describe('a live read that is paused', () => {
  const paused = async (read: Read) => {
    const served = await opened(read);
    const [live] = served.reads;
    if (live === undefined) throw new Error('not followed');
    live.pause();
    return { ...served, live };
  };

  it('is followed no more, and asked again when it resumes', async () => {
    const read: Read = { answered: ['a'] };
    const { live, latest, bodies, timesAsked } = await paused(read);
    expect(latest()?.signal.aborted).toBe(true);
    read.answered = ['b'];
    await live.resume();
    expect(bodies).toEqual([['b']]);
    latest()?.onChange(answer(['c']));
    expect(bodies).toEqual([['b'], ['c']]);
    await live.resume();
    expect(timesAsked()).toBe(2);
  });

  it('tells nothing where the answer is the one told last', async () => {
    const { live, bodies } = await paused({ answered: ['a'] });
    await live.resume();
    expect(bodies).toEqual([]);
  });

  it('lets a change that comes while it is asked again stand', async () => {
    const read: Read = { answered: ['a'] };
    const { live, latest, bodies } = await paused(read);
    read.answered = ['b'];
    const resuming = live.resume();
    latest()?.onChange(answer(['c']));
    await resuming;
    expect(bodies).toEqual([['c']]);
  });

  it('rejects where it is refused, and can be asked again', async () => {
    const read: Read = { answered: ['a'], refused: true };
    const { live, latest, bodies } = await paused(read);
    await expect(live.resume()).rejects.toThrow('403');
    expect(latest()?.signal.aborted).toBe(true);
    delete read.refused;
    read.answered = ['b'];
    await live.resume();
    expect(bodies).toEqual([['b']]);
  });
});

describe('a shell following a read', () => {
  it('a later answer lands in the action and reaches the terminal as a new frame', async () => {
    const roster = {
      id: 'roster',
      data: { rows: [] },
      layout: { component: 'List', props: { items: '$.rows' } },
      endpoints: { load: { url: '/api/vex', method: 'POST', target: 'rows' } },
      lifecycle: { mount: [{ call: 'load' }] },
    };
    const app = {
      charter: { public: ['roster'] },
      assignments: {},
      actions: { roster },
      shell: { canvases: [{ id: 'main', initial: 'roster' }] },
    } as unknown as NiscApp;

    const served: ReturnType<typeof serving>[] = [];
    const wire = (): FetchFn => async (_url, init) => {
      const one = serving({ answered: ['Ada'] }, new Set(), init?.signal);
      served.push(one);
      const { follower } = one;
      await follower.ask();
      follower.handedOver(['Ada']);
      return { ok: true, status: 200, json: async () => ['Ada'], text: async () => '["Ada"]', onChange: follower.onChange };
    };
    const ctx: HostSetup = {
      app,
      resolve: async () => ({ roles: ['public'], scope: {}, catalog: { ids: ['roster'], hash: 'h' }, variants: new Map() }),
      wire,
    };
    const sent: string[] = [];
    const connection: Connection = { send: (text) => void sent.push(text), close: () => {}, onMessage: () => {}, onClose: () => {} };

    const session = await standHost(hostConfig(ctx)).session('t', 'usr_1');
    await tick();
    session.attach(connection);
    await tick();
    expect(sent.join('\n')).toContain('Ada');
    expect(sent.join('\n')).not.toContain('Ben');

    served[0]?.latest()?.onChange(answer(['Ada', 'Ben']));
    await tick();
    await tick();
    expect(sent.at(-1)).toContain('Ben');

    session.shell.clear('main');
    expect(served[0]?.latest()?.signal.aborted).toBe(true);
  });
});
