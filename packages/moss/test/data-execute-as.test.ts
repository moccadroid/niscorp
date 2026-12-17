import { describe, it, expect, vi } from 'vitest';
import { createScopePolicy } from '@niscorp/vex';
import type { ExecuteRecord, MutationClient, ScopePolicy } from '@niscorp/vex';
import { createExecuteAs, createExecuteAsOrThrow, ExecuteAsError } from '../src/data/policy';
import { engineDouble, entriesDouble } from './data-double';

const POLICIES: Readonly<Record<string, ScopePolicy>> = {
  reader: createScopePolicy(new Set(['notes.read'])),
  writer: createScopePolicy(new Set(['notes.read', 'notes.write.insert'])),
};
const NOTHING = createScopePolicy(new Set());

const world = async () => {
  const double = await engineDouble();
  const asked: { roles: readonly string[]; reach?: string }[] = [];
  const records: ExecuteRecord[] = [];
  const executeAs = createExecuteAs({
    engine: double.engine,
    db: double.db,
    policyFor: (roles) => {
      asked.push({ roles });
      return POLICIES[roles[0] ?? ''] ?? NOTHING;
    },
    policyAtReach: (roles, reach) => {
      asked.push({ roles, reach });
      return POLICIES[roles[0] ?? ''] ?? NOTHING;
    },
    onExecute: (record) => records.push(record),
  });
  return { ...double, executeAs, asked, records };
};

const logged = async <T>(run: () => Promise<T>): Promise<{ answer: T; lines: string[] }> => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const answer = await run();
    return { answer, lines: error.mock.calls.map((call) => String(call[0])) };
  } finally {
    error.mockRestore();
  }
};

describe('executeAs — a seeded entry as a charter role', () => {
  it('answers what a seeded read returns, under the policy of the one role named', async () => {
    const { executeAs, asked } = await world();
    expect(await executeAs('reader', 'notes/all', {})).toEqual([{ id: 1, body: 'first' }]);
    expect(asked.every((ask) => ask.roles.length === 1 && ask.roles[0] === 'reader')).toBe(true);
  });

  it('asks for the role\'s policy once for a call, whether it reads or writes', async () => {
    const { executeAs, asked } = await world();
    await executeAs('reader', 'notes/all', {});
    expect(asked).toEqual([{ roles: ['reader'] }]);
    asked.length = 0;
    await executeAs('writer', 'notes/add', { body: 'hello' });
    expect(asked).toEqual([{ roles: ['writer'] }]);
  });

  it('replays a seeded write on the client it was handed, with the context it was given', async () => {
    const { executeAs, written } = await world();
    expect(await executeAs('writer', 'notes/add', { body: 'hello' })).toEqual({ id: 7, body: 'written' });
    expect(written).toHaveLength(1);
    expect(written[0]?.sql).toMatch(/^INSERT INTO/);
    expect(written[0]?.params).toContain('hello');
  });

  it('a role with no grant for the entry is refused: nothing is answered, and it is logged', async () => {
    const { executeAs, written } = await world();
    const read = await logged(() => executeAs('nobody', 'notes/all', {}));
    expect(read.answer).toBeUndefined();
    expect(read.lines.some((line) => line.includes('"notes/all" as "nobody" refused'))).toBe(true);
    const write = await logged(() => executeAs('reader', 'notes/add', { body: 'hello' }));
    expect(write.answer).toBeUndefined();
    expect(written).toHaveLength(0);
  });

  it('runs seeded entries only', async () => {
    const { executeAs, read } = await world();
    const unseeded = await logged(() => executeAs('reader', 'notes/never-seeded', {}));
    expect(unseeded.answer).toBeUndefined();
    expect(unseeded.lines.some((line) => line.includes('"notes/never-seeded" as "reader" refused'))).toBe(true);
    expect(read).toHaveLength(0);
  });

  it('an entry that demands a reach is served at that reach, for the same role', async () => {
    const { executeAs, asked } = await world();
    expect(await executeAs('reader', 'notes/mine', {})).toEqual([{ id: 1, body: 'first' }]);
    expect(asked).toContainEqual({ roles: ['reader'], reach: 'personal' });
  });

  it('reports each execution with the scope the caller supplied, and no principal in it', async () => {
    const { executeAs, records } = await world();
    await executeAs('reader', 'notes/all', {}, { studioId: 'st_1' });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ kind: 'query', status: 'ok', fingerprint: 'notes/all', scope: { studioId: 'st_1' } });
  });
});

describe('executeAs — a write that would move a row out of its update rule', () => {
  const STUDIO: ScopePolicy = { default: 'deny', entities: { notes: { read: [], update: [{ match: 'studio_id', to: 'userId' }] } } };

  const move = async (checkMovedRows: boolean | undefined) => {
    const double = await engineDouble();
    double.askFirst(await entriesDouble([{ fingerprint: 'notes/move', mutation: { op: 'update', table: 'notes', set: { studio_id: { $context: 'studio' } }, where: { eq: ['notes.id', { $context: 'id' }] } } }]));
    const executeAs = createExecuteAs({
      engine: double.engine,
      db: double.db,
      policyFor: () => STUDIO,
      policyAtReach: () => STUDIO,
      ...(checkMovedRows !== undefined ? { checkMovedRows } : {}),
    });
    await logged(() => executeAs('writer', 'notes/move', { id: 7, studio: 'elsewhere' }, { userId: 'usr_writer' }));
    return double.written.map((write) => write.sql);
  };

  it('is checked first, by default', async () => {
    expect((await move(undefined))[0]).toMatch(/^SELECT /);
  });

  it('runs as the update alone with checkMovedRows: false', async () => {
    expect(await move(false)).toEqual(['UPDATE notes SET studio_id = $1 WHERE (notes.id = $2 AND notes.studio_id = $3) RETURNING *, pg_current_xact_id()::text AS "vex:transaction"']);
  });
});

describe('executeAsOrThrow — the same call, where a write that did not happen stops its caller', () => {
  const WRITER: ScopePolicy = { default: 'deny', entities: { notes: { public: true }, tags: { public: true } } };

  const both = async (db?: MutationClient) => {
    const double = await engineDouble();
    const deps = { engine: double.engine, db: db ?? double.db, policyFor: () => WRITER, policyAtReach: () => WRITER };
    return { ...double, executeAs: createExecuteAs(deps), executeAsOrThrow: createExecuteAsOrThrow(deps) };
  };

  const thrownBy = async (run: () => Promise<unknown>): Promise<ExecuteAsError> => {
    const { answer } = await logged(() => run().catch((error: unknown) => error));
    if (!(answer instanceof ExecuteAsError)) throw new Error('no ExecuteAsError was thrown');
    return answer;
  };

  it('answers what executeAs answers when the entry runs', async () => {
    const { executeAs, executeAsOrThrow } = await both();
    expect(await executeAsOrThrow('writer', 'notes/add', { body: 'hello' })).toEqual(await executeAs('writer', 'notes/add', { body: 'hello' }));
    expect(await executeAsOrThrow('writer', 'notes/all', {})).toEqual([{ id: 1, body: 'first' }]);
  });

  it('answers the empty list of an update that matched no row: that is no refusal', async () => {
    const { executeAsOrThrow, askFirst } = await both({ query: async () => ({ rows: [] }) });
    askFirst(await entriesDouble([{ fingerprint: 'notes/edit', mutation: { op: 'update', table: 'notes', set: { body: { $context: 'body' } }, where: { eq: ['notes.id', { $context: 'id' }] } } }]));
    expect(await executeAsOrThrow('writer', 'notes/edit', { id: 7, body: 'hello' })).toEqual([]);
  });

  it('throws vex\'s refusal with its status, code and details, and a message that names nothing of the database', async () => {
    const query: MutationClient['query'] = async () => ({ rows: [] });
    const { executeAs, executeAsOrThrow, askFirst } = await both({ query, transaction: (run) => run({ query }) });
    askFirst(
      await entriesDouble([
        {
          fingerprint: 'notes/claim',
          mutation: [
            { op: 'update', table: 'notes', set: { studio_id: 'st_1' }, where: { eq: ['notes.id', { $context: 'id' }] } },
            { op: 'insert', table: 'tags', values: { id: { $returned: 'notes.id' } } },
          ],
        },
      ]),
    );
    const error = await thrownBy(() => executeAsOrThrow('writer', 'notes/claim', { id: 7 }));
    expect(error).toMatchObject({ fingerprint: 'notes/claim', status: 400, code: 'execution_error', details: { returned: 'notes.id', rows: 0 } });
    expect(error.vexMessage).toContain('Nothing was written');
    expect(error.message).toBe('This could not be completed.');

    const ignored = await logged(() => executeAs('writer', 'notes/claim', { id: 7 }));
    expect(ignored.answer).toBeUndefined();
    expect(ignored.lines).toEqual(['[moss:executeAs] "notes/claim" as "writer" refused (400)']);
  });

  it('throws a database\'s failure as a 500, with the database\'s own code where it gave one', async () => {
    const unreachable = await both({ query: async () => { throw new Error('Connection terminated unexpectedly'); } });
    expect(await thrownBy(() => unreachable.executeAsOrThrow('writer', 'notes/add', { body: 'hello' }))).toMatchObject({ status: 500, code: 'execution_error', vexMessage: 'Connection terminated unexpectedly' });

    const taken = await both({ query: async () => { throw Object.assign(new Error('duplicate key value violates unique constraint "notes_pkey"'), { code: '23505' }); } });
    const error = await thrownBy(() => taken.executeAsOrThrow('writer', 'notes/add', { body: 'hello' }));
    expect(error).toMatchObject({ status: 500, code: '23505' });
    expect(error.message).toBe('This could not be completed.');
  });
});
