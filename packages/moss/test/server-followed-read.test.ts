import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { scopeGrants } from '@niscorp/vex';
import type { Charter } from '@niscorp/charter';
import type { SeedEntry } from '@niscorp/vex';
import { createDataWith } from '../src/data/data';
import { createGrammarUpgrader } from '../src/data/engine';
import { createIdentity } from '../src/identity';
import { createInternalWire } from '../src/server/hosts';
import type { Env } from '../src/server/moss-server';
import { mountRoutes } from '../src/server/routes';
import { READ_NOTES, engineDouble, entriesDouble } from './data-double';

const MINUTE = 60_000;

const charter: Charter = { public: [], reader: { data: ['notes.read'] } };

const DATED: SeedEntry = {
  ...READ_NOTES,
  fingerprint: 'notes/dated',
  refresh: 'reactive',
  shape: [{ body: '', on: '' }],
  mapping: { $map: { over: { $ref: '$.result' }, as: 'row', body: { body: { $get: { from: { $var: 'row' }, path: ['body'] } }, on: { $ref: '$.scope.today' } } } },
};

const open = async () => {
  const now = { today: 'mon', roles: ['reader'] };
  const rows = [{ id: 1, body: 'first' }];
  const double = await engineDouble(rows);
  double.askFirst(await entriesDouble([DATED]));
  const data = createDataWith(
    { engine: double.engine, adapter: double.adapter, grants: scopeGrants(['notes']), grammars: await createGrammarUpgrader({}), upgradeStore: async () => undefined, askFirst: double.askFirst },
    { db: double.db, charter },
  );
  const identity = createIdentity({
    seam: { resolve: async () => ({ roles: now.roles, scope: {} }) },
    scope: () => ({ today: now.today }),
    readAs: async () => undefined,
    revalidateMs: MINUTE,
  });
  const server = new Hono<Env>();
  mountRoutes(server, { app: {}, session: async (token) => token, credentials: [], identity, running: { catalogFor: () => ({ ids: [], hash: '' }) }, data });
  const call = new AbortController();
  const answer = await createInternalWire(server)('usr_1')('/api/vex', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fingerprint: 'notes/dated', context: {} }),
    signal: call.signal,
  });
  const later: unknown[] = [];
  answer.onChange?.((body) => later.push(body));
  const close = (): void => {
    call.abort();
    double.engine.rows.stop();
    identity.stop();
  };
  const write = async (body: string): Promise<void> => {
    rows[0] = { id: 1, body };
    double.engine.invalidate(['notes']);
    await vi.advanceTimersByTimeAsync(20);
  };
  return { now, first: await answer.json(), later, write, close };
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a read a shell left open', () => {
  it('follows the app’s clock', async () => {
    const { now, first, later, close } = await open();
    expect(first).toEqual([{ body: 'first', on: 'mon' }]);
    now.today = 'tue';
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(later).toEqual([[{ body: 'first', on: 'tue' }]]);
    close();
  });

  it('is answered no more once its reader has lost the role that read it, though nobody told moss', async () => {
    const { now, later, write, close } = await open();
    now.roles = ['public'];
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await write('second');
    expect(later).toEqual([]);

    now.roles = ['reader'];
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(later).toEqual([[{ body: 'second', on: 'mon' }]]);
    close();
  });
});
