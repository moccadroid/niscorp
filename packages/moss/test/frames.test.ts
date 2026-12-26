import { describe, expect, it } from 'vitest';
import type { NiscApp } from '../src/manifest';
import { hostConfig, standHost } from './shell-host-double';

// What a function of an app without a database can answer: the list it keeps, not a copy.
const kept: string[] = [];

const app = {
  charter: { public: ['clock', 'note', 'rows'] },
  assignments: {},
  actions: {
    rows: {
      id: 'rows',
      data: { rows: [] },
      endpoints: { load: { fn: 'rows.all', target: 'rows' } },
      lifecycle: { mount: [{ call: 'load' }] },
      layout: { component: 'Text', children: '{{$.rows}}' },
    },
    clock: { id: 'clock', data: { n: 0 }, layout: { component: 'Text', children: '$.n' } },
    note: { id: 'note', data: { said: 'nothing' }, layout: { component: 'Text', children: '$.said' } },
  },
  shell: { canvases: [{ id: 'main', initial: 'clock' }, { id: 'side', initial: 'note' }, { id: 'list', initial: 'rows' }] },
  functions: () => [{ id: 'rows.all', description: 'All rows', execute: async () => kept }],
} as unknown as NiscApp;

const turn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

const opened = async () => {
  const shells = standHost(
    hostConfig({
      app,
      resolve: async () => ({ roles: ['public'], scope: {}, catalog: { ids: ['clock', 'note', 'rows'], hash: 'h' }, variants: new Map() }),
      wire: () => async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' }),
    }),
  );
  const session = await shells.session('tok', 'usr_1');
  const sent: { type: string; canvas?: string; tree: unknown }[] = [];
  const connection = { send: (text: string) => void sent.push(JSON.parse(text)), close: () => {} };
  session.attach(connection);
  await turn();
  sent.length = 0;
  const runtimeOn = (canvas: string) => session.shell.getRuntime(session.shell.getCanvasState(canvas).active?.id ?? '');
  return { shells, session, connection, sent, runtimeOn };
};

describe('what a shell sends when it changes', () => {
  it('several changes in one turn of the event loop are one frame, with the last of them in it', async () => {
    const { shells, sent, runtimeOn } = await opened();
    for (const n of [1, 2, 3]) {
      runtimeOn('main')?.setData({ n });
      await Promise.resolve();
    }
    await turn();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'render', canvas: 'main' });
    expect(JSON.stringify(sent[0]?.tree)).toContain('"3"');
    shells.stop();
  });

  it('a change of one canvas sends that canvas and no other, and one that comes to the same sends none', async () => {
    const { shells, sent, runtimeOn } = await opened();
    runtimeOn('side')?.setData({ said: 'hello' });
    await turn();
    expect(sent.map((message) => message.canvas)).toEqual(['side']);
    runtimeOn('side')?.setData({ said: 'hello' });
    await turn();
    expect(sent).toHaveLength(1);
    shells.stop();
  });

  it('a list a function keeps and adds to shows at the next change of anything', async () => {
    const { shells, sent, runtimeOn } = await opened();
    kept.push('a new row');
    runtimeOn('main')?.setData({ n: 1 });
    await turn();
    expect(JSON.stringify(sent.find((message) => message.canvas === 'list')?.tree)).toContain('a new row');
    shells.stop();
  });

  it('whoever comes back is sent the screens as they are by then', async () => {
    const { shells, session, connection, sent, runtimeOn } = await opened();
    session.detach(connection);
    runtimeOn('main')?.setData({ n: 9 });
    await turn();
    expect(sent).toEqual([]);
    session.attach(connection);
    expect(JSON.stringify(sent.find((message) => message.canvas === 'main'))).toContain('"9"');
    shells.stop();
  });
});
