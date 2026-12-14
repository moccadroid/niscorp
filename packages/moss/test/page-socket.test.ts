import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ActionDefinition } from '@niscorp/nova';
import type { ShellHost } from '../src/shells';
import { hostConfig, standHost } from './shell-host-double';
import type { HostSetup } from './shell-host-double';
import { createSocket } from '../src/socket';
import { offerToken, offeredToken } from '../src/protocol';
import type { Connection } from '../src/socket';
import { createPageRouter } from '../src/documents';
import { createWire } from '../src/client';
import type { WireEnv } from '../src/client';
import type { NiscApp, PageManifest } from '../src/manifest';
import { turn } from './turn';

const tick = turn;

const search: ActionDefinition = { id: 'search', data: { q: '', topic: '' }, layout: { component: 'Input', model: '$.q' } };
const counter: ActionDefinition = { id: 'counter', data: { n: 0 }, layout: { component: 'Button', ref: 'bump' }, triggers: [{ event: 'ui:click', ref: 'bump', do: [{ increment: 'n' }] }] };

const page: PageManifest = { path: '/find/:topic', params: 'main', canvases: [{ id: 'main', initial: 'search' }] };
const app = { charter: {}, assignments: {}, actions: { search, counter }, shell: { canvases: [{ id: 'main', initial: 'counter' }] }, pages: { find: page } } as unknown as NiscApp;

const context: HostSetup = {
  app,
  resolve: async () => ({ roles: ['public'], scope: {}, catalog: { ids: ['search', 'counter'], hash: 'h' }, variants: new Map() }),
  wire: () => async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' }),
};

const socketOf = (): { accept: ReturnType<typeof createSocket>; shells: ShellHost; pages: ShellHost } => {
  const shells = standHost(hostConfig(context));
  const pages = standHost(hostConfig({ ...context, manifest: page, kept: false }));
  const router = createPageRouter({ find: page });
  const accept = createSocket({
    session: (token) => (token === 'good' ? 'usr_1' : null),
    catalog: () => ({ ids: ['search', 'counter'], hash: 'h' }),
    shells,
    page: (path) => {
      const matched = router.match(path);
      return matched === undefined ? undefined : { host: pages, inputs: { main: matched.params } };
    },
    revalidateMs: 0,
  });
  return { accept, shells, pages };
};

const connect = async (accept: ReturnType<typeof createSocket>, url: string, token: string | null = null): Promise<Record<string, unknown>[]> => {
  const sent: Record<string, unknown>[] = [];
  const connection: Connection = { send: (text) => void sent.push(JSON.parse(text) as Record<string, unknown>), close: () => {}, onMessage: () => {}, onClose: () => {}, upgrade: { offered: offerToken(token) } };
  await accept(url, connection);
  // A shell sends a pass at once and another on the next turn.
  await tick();
  await tick();
  return sent;
};

const actionOn = (sent: Record<string, unknown>[]): string => JSON.stringify(sent.find((message) => message['type'] === 'render')?.['tree']);

describe('the socket — a path decides which shell', () => {
  it('no path, or a path that is nobody’s page: the app’s shell', async () => {
    const { accept } = socketOf();
    expect(actionOn(await connect(accept, '/socket?protocol=2'))).toContain('"definitionId":"counter"');
    expect(actionOn(await connect(accept, '/socket?protocol=2&path=%2Felsewhere'))).toContain('"definitionId":"counter"');
  });

  it('a page’s path: that page’s shell, seeded with the path’s parameters', async () => {
    const { accept, pages } = socketOf();
    const sent = await connect(accept, '/socket?protocol=2&path=%2Ffind%2Fwine');
    expect(actionOn(sent)).toContain('"definitionId":"search"');
    const signedIn = await connect(accept, '/socket?protocol=2&path=%2Ffind%2Fwine', 'good');
    expect(actionOn(signedIn)).toContain('"definitionId":"search"');
    expect(pages.list()).toEqual([]);
  });

  it('a signed-in terminal on a page does not build their app shell', async () => {
    const { accept, shells } = socketOf();
    await connect(accept, '/socket?protocol=2&path=%2Ffind%2Fwine', 'good');
    expect(shells.list()).toEqual([]);
    await connect(accept, '/socket?protocol=2', 'good');
    expect(shells.list().map((shell) => shell.principal)).toEqual(['usr_1']);
  });

  it('a seed that is not one is ignored, not trusted', async () => {
    const { accept } = socketOf();
    const sent = await connect(accept, '/socket?protocol=2&seed=act-1%22%3E');
    expect(actionOn(sent)).not.toContain('act-act-1');
    expect(actionOn(sent)).toMatch(/"instanceId":"act-[0-9a-f-]{36}"/);
  });
});

describe('the socket — a page that connects on the first press', () => {
  const titled: ActionDefinition = {
    id: 'titled',
    data: { title: 'loading' },
    endpoints: { load: { url: '/title', method: 'GET', target: 'title' } },
    lifecycle: { mount: [{ call: 'load' }] },
    layout: { component: 'Text', children: '$.title' },
  };
  const opened = (connect: 'press' | undefined, answerAfterMs: number) => {
    const host = standHost(
      hostConfig({
        app: { ...app, actions: { titled } } as unknown as NiscApp,
        manifest: { canvases: [{ id: 'main', initial: 'titled' }] },
        kept: false,
        resolve: async () => ({ roles: ['public'], scope: {}, catalog: { ids: ['titled'], hash: 'h' }, variants: new Map() }),
        wire: () => async () => {
          await new Promise((resolve) => setTimeout(resolve, answerAfterMs));
          return { ok: true, status: 200, json: async () => 'whole', text: async () => '"whole"' };
        },
      }),
    );
    const accept = createSocket({ session: () => null, catalog: () => ({ ids: [], hash: 'h' }), page: () => ({ host, inputs: {}, ...(connect === undefined ? {} : { connect }) }), revalidateMs: 0 });
    const sent: Record<string, unknown>[] = [];
    void accept('/socket?protocol=2&path=%2Fslow', { send: (text) => void sent.push(JSON.parse(text) as Record<string, unknown>), close: () => {}, onMessage: () => {}, onClose: () => {} });
    return { first: () => actionOn(sent), stop: host.stop };
  };

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('is sent its screen once it is whole, so a press made on the drawn one finds the same', async () => {
    const press = opened('press', 50);
    const atOnce = opened(undefined, 50);
    await vi.advanceTimersByTimeAsync(100);
    expect(press.first()).toContain('whole');
    expect(atOnce.first()).toContain('loading');
    press.stop();
    atOnce.stop();
  });

  it('…or as it is after two seconds, where something does not answer', async () => {
    const press = opened('press', 60_000);
    await vi.advanceTimersByTimeAsync(1_900);
    expect(press.first()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(press.first()).toContain('loading');
    press.stop();
  });
});

let urls: string[] = [];
let offers: string[][] = [];
const env = (token: string | null = null): WireEnv => ({
  tokens: { load: () => token, save: () => {}, clear: () => {} },
  socket: ({ url, offered }) => {
    urls.push(url);
    offers.push(offered);
    return { send: () => {}, close: () => {}, onopen: null, onmessage: null, onclose: null } as unknown as WebSocket;
  },
  defaultUrl: () => 'ws://host/socket',
});

describe('the wire — a page that needs no socket opens none', () => {
  beforeEach(() => {
    urls = [];
    offers = [];
  });

  it('a drawn page with nothing left to happen: `static`, and no socket', () => {
    const wire = createWire({ env: env(), initial: { frame: [], trees: {}, principal: false, live: false, path: '/about' } });
    expect(wire.status()).toBe('static');
    expect(urls).toEqual([]);
    wire.dispatch('main', { type: 'ui:click', ref: 'x' } as never);
  });

  it('…until it is asked for one: `reset` connects, naming the page’s path', () => {
    const wire = createWire({ env: env(), initial: { frame: [], trees: {}, principal: false, live: false, path: '/about' } });
    wire.reset();
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('path=%2Fabout');
  });

  it('a live page connects at once, naming its path and its seed', () => {
    createWire({ env: env(), initial: { frame: [], trees: {}, principal: false, live: true, path: '/find/wine', seed: 'abcdef0123' } });
    expect(urls[0]).toContain('path=%2Ffind%2Fwine');
    expect(urls[0]).toContain('seed=abcdef0123');
  });

  it('a page that does not say is not concluded finished', () => {
    createWire({ env: env(), initial: { frame: [], trees: {}, principal: false } });
    expect(urls).toHaveLength(1);
  });

  it('a page that was not drawn on the server can still name its path', () => {
    createWire({ env: env(), path: '/find/wine' });
    expect(urls[0]).toContain('path=%2Ffind%2Fwine');
  });

  it('a static page drawn for nobody, opened by somebody with a token: it connects, as them', () => {
    createWire({ env: env('tok'), initial: { frame: [], trees: {}, principal: false, live: false, path: '/about' } });
    expect(urls).toHaveLength(1);
    expect(offeredToken(offers[0])).toBe('tok');
    expect(urls[0]).toContain('path=%2Fabout');
  });
});
