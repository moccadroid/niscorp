import { NovaError } from '@niscorp/nova';
import { describe, expect, it, vi } from 'vitest';
import type { NiscApp } from '../src/manifest';
import { hostConfig, standHost } from './shell-host-double';
import { turn } from './turn';

const signIn = {
  id: 'signIn',
  data: { people: 'Ada Lovelace', n: 0, rows: [{ id: 'signIn', who: 'Ada Lovelace' }] },
  endpoints: { load: { url: '/api/load', method: 'GET' } },
  lifecycle: { mount: [{ call: 'load' }] },
  triggers: [
    { message: 'bump', do: [{ increment: 'n' }] },
    { message: 'sort', do: [{ reconcile: { to: '$.rows', action: 'id', canvas: 'board' } }] },
    { message: 'open', do: [{ push: { action: '{{$.people}}' } }] },
  ],
  layout: {
    component: 'Select',
    props: { options: { $prism: { $map: { over: { $ref: '$.people' }, as: 'p', body: { $var: 'p' } } } }, hint: { $prism: { $ref: '$.notLoaded' } } },
    children: '{{$.n}}',
  },
};

const app = {
  charter: { public: ['signIn'] },
  assignments: {},
  actions: { signIn },
  reconcilers: {
    byRow: (_shell: unknown, _canvas: unknown, [first]: { row: { who: string } }[]) => {
      throw new NovaError('RENDER_ERROR', 'no place for the row', { name: first?.row.who });
    },
  },
  shell: { canvases: [{ id: 'main', initial: 'signIn' }, { id: 'board', mode: 'list', reconcile: 'byRow' }], layout: { component: 'Select' } },
} as unknown as NiscApp;

const hostOf = () =>
  standHost(
    hostConfig({
      app,
      resolve: async () => ({ roles: ['public'], scope: {}, catalog: { ids: ['signIn'], hash: 'h' }, variants: new Map() }),
      wire: () => async () => {
        const body = { message: 'duplicate key (email)=(ada@example.com)' };
        return { ok: false, status: 409, json: async () => body, text: async () => JSON.stringify(body) };
      },
    }),
  );

describe('what a screen reports to the server log', () => {
  it('is one line for each failure in each shell, with codes and names and no text of the error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const host = hostOf();
    const session = await host.session('t', 'ada');
    session.attach({ send: () => {}, close: () => {} });
    await turn();
    for (let i = 0; i < 3; i += 1) {
      session.publish('bump');
      session.publish('open');
      session.publish('sort');
      await turn();
    }
    const lines = [
      '[moss/shells] a screen reported RENDER_ERROR prism="E_TYPE" op="$map.over" prop="options" component="Select" actionId="signIn"',
      '[moss/shells] a screen reported LIFECYCLE_ERROR hook="mount" endpoint="load" status=409 actionId="signIn"',
      '[moss/shells] a screen reported UNKNOWN_ACTION',
      '[moss/shells] a screen reported RENDER_ERROR',
    ];
    expect(error.mock.calls.map((args) => args.join(' ')).sort()).toEqual([...lines].sort());

    error.mockClear();
    (await host.session('t2', 'grace')).shell.getCanvasRenderTree('main');
    await turn();
    expect(error.mock.calls.map((args) => args.join(' '))).toContain(lines[1]);
    host.stop();
  });
});
