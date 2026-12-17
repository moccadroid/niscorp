import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import pg from 'pg';
import { createPgPool, RAW_DATE_PARSERS } from '../../src/adapters/pg/index.js';

type Sent = {
  text: string;
  values?: unknown[];
  types?: { getTypeParser: (oid: number, format?: 'text' | 'binary') => (value: string) => unknown };
};

const FIELDS = [{ name: 'id', tableID: 16384, columnID: 1, dataTypeID: 25, dataTypeSize: -1, dataTypeModifier: -1, format: 'text' }];

const stubPool = () => {
  const onPool: Sent[] = [];
  const onClient: Sent[] = [];
  const released: number[] = [];
  const pool = {
    query: async (config: Sent) => {
      onPool.push(config);
      return { rows: [{ id: 'r1' }], fields: FIELDS };
    },
    connect: async () => ({
      query: async (config: Sent) => {
        onClient.push(config);
        return { rows: [{ id: 'r2' }], fields: FIELDS };
      },
      release: () => {
        released.push(1);
      },
    }),
  };
  return { pool, onPool, onClient, released };
};

const texts = (sent: Sent[]): string[] => sent.map((config) => config.text);

describe('the node-postgres pool shim', () => {
  it('commits a transaction on one client and returns what the callback returned', async () => {
    const { pool, onPool, onClient, released } = stubPool();
    const result = await createPgPool(pool).transaction?.(async (tx) => {
      await tx.query('INSERT INTO notes (id) VALUES ($1)', ['n1']);
      return 'done';
    });
    expect(result).toBe('done');
    expect(texts(onClient)).toEqual(['BEGIN', 'INSERT INTO notes (id) VALUES ($1)', 'COMMIT']);
    expect(onClient[1]?.values).toEqual(['n1']);
    expect(onPool).toEqual([]);
    expect(released).toHaveLength(1);
  });

  it('rolls back and rethrows when the callback throws, and still releases the client', async () => {
    const { pool, onClient, released } = stubPool();
    const failure = new Error('step failed');
    await expect(
      createPgPool(pool).transaction?.(async (tx) => {
        await tx.query('SELECT 1');
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(texts(onClient)).toEqual(['BEGIN', 'SELECT 1', 'ROLLBACK']);
    expect(released).toHaveLength(1);
  });

  const poolOf = (answer: (text: string) => void) => {
    const client = Object.assign(new EventEmitter(), {
      query: async ({ text }: Sent) => {
        answer(text);
        return { rows: [], fields: FIELDS };
      },
      release: (destroy?: boolean) => {
        released.push(destroy === true ? 'thrown away' : 'given back');
      },
    });
    const released: string[] = [];
    return { client, released, pool: { query: client.query, connect: async () => client } };
  };

  it('throws the client away when the rollback fails too, and tells the first failure', async () => {
    const timedOut = new Error('Query read timeout');
    const { pool, released } = poolOf((text) => {
      if (text === 'SELECT 1') throw timedOut;
      if (text === 'ROLLBACK') throw new Error('the rollback timed out too');
    });
    await expect(createPgPool(pool).transaction?.((tx) => tx.query('SELECT 1'))).rejects.toBe(timedOut);
    expect(released).toEqual(['thrown away']);
  });

  it('gives the client back when the rollback was answered', async () => {
    const { pool, released } = poolOf((text) => {
      if (text === 'SELECT 1') throw new Error('refused');
    });
    await expect(createPgPool(pool).transaction?.((tx) => tx.query('SELECT 1'))).rejects.toThrow('refused');
    expect(released).toEqual(['given back']);
  });

  it('fails the transaction, and not the process, when the connection is lost between two statements', async () => {
    let lost = false;
    const { client, pool, released } = poolOf(() => {
      if (lost) throw new Error('not queryable');
    });
    await expect(
      createPgPool(pool).transaction?.(async () => {
        lost = true;
        client.emit('error', new Error('Connection terminated unexpectedly'));
      }),
    ).rejects.toThrow('not queryable');
    expect(released).toEqual(['thrown away']);
    expect(client.listenerCount('error')).toBe(0);
  });

  it('reads DATE and TIMESTAMPTZ raw with the parsers, in and out of a transaction, and every other type as pg does', async () => {
    const { pool, onPool, onClient } = stubPool();
    const shimmed = createPgPool(pool, RAW_DATE_PARSERS);
    await shimmed.query('SELECT 1');
    await shimmed.transaction?.((tx) => tx.query('SELECT 2'));

    for (const sent of [onPool[0], onClient[1]]) {
      const types = sent?.types;
      expect(types?.getTypeParser(1082)('2026-10-26')).toBe('2026-10-26');
      expect(types?.getTypeParser(1184)('2026-10-26 09:30:00+00')).toBe('2026-10-26 09:30:00+00');
      expect(types?.getTypeParser(23)('42')).toBe(42);
    }
  });

  it("leaves pg's own parsing alone without parsers", async () => {
    const { pool, onPool } = stubPool();
    await createPgPool(pool).query('SELECT 1');
    expect(onPool[0]).toEqual({ text: 'SELECT 1' });
  });

  it('answers fields as name and type id only', async () => {
    const { pool } = stubPool();
    const shimmed = createPgPool(pool);
    const read = await shimmed.query('SELECT id FROM notes');
    const inTransaction = await shimmed.transaction?.((tx) => tx.query('SELECT id FROM notes'));
    expect(read).toEqual({ rows: [{ id: 'r1' }], fields: [{ name: 'id', dataTypeID: 25 }] });
    expect(inTransaction?.fields).toEqual([{ name: 'id', dataTypeID: 25 }]);
  });

  it('takes a pg.Pool as it is', async () => {
    const real = new pg.Pool();
    expect(createPgPool(real).transaction).toBeTypeOf('function');
    await real.end();
  });
});

describe('the node-postgres pool shim — listening', () => {
  const listeningPool = (max?: number) => {
    const sent: string[] = [];
    const released: (boolean | undefined)[] = [];
    const client = Object.assign(new EventEmitter(), {
      query: async (config: Sent) => {
        sent.push(config.text);
        return { rows: [], fields: [] };
      },
      release: (destroy?: boolean) => void released.push(destroy),
    });
    const pool = { query: async () => ({ rows: [], fields: [] }), connect: async () => client, ...(max === undefined ? {} : { options: { max } }) };
    return { pool, client, sent, released };
  };

  it("hears its channel's notifications on a connection of its own, and ends that connection when closed", async () => {
    const { pool, client, sent, released } = listeningPool();
    const heard: string[] = [];
    const close = await createPgPool(pool).listen!('vex_changes', (payload) => heard.push(payload), () => heard.push('lost'));
    client.emit('notification', { channel: 'vex_changes', payload: 'a' });
    client.emit('notification', { channel: 'other', payload: 'b' });
    await close();
    client.emit('notification', { channel: 'vex_changes', payload: 'c' });
    expect(heard).toEqual(['a']);
    expect(sent).toEqual(['LISTEN "vex_changes"', 'UNLISTEN *']);
    expect(released).toEqual([true]);
  });

  it('says once that the connection was lost', async () => {
    const { pool, client } = listeningPool();
    let lost = 0;
    await createPgPool(pool).listen!('vex_changes', () => {}, () => (lost += 1));
    client.emit('end');
    client.emit('error', new Error('gone'));
    expect(lost).toBe(1);
  });

  it('a pool of one connection does not listen: every other query would wait for it', () => {
    expect(createPgPool(listeningPool(1).pool).listen).toBeUndefined();
    expect(createPgPool(listeningPool(2).pool).listen).toBeTypeOf('function');
  });
});
