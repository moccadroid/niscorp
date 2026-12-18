import { describe, it, expect, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createTide, createTideDriver } from '../src/index';
import type { ReflexInput, TideChanges } from '../src/index';
import { createTideStore, TIDE_TABLES } from '../src/store/postgres';
import type { TidePool } from '../src/store/postgres';
import { oneDatabase, testTransform } from './support';

// Real time and a real database: what a host's feed does, a statement trigger on tide's tables and LISTEN.
const database = oneDatabase();

const CHANNEL = 'tide_written';

const told = async (db: PGlite): Promise<TideChanges> => {
  await db.exec(`
    CREATE OR REPLACE FUNCTION tide_written() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF EXISTS (SELECT 1 FROM written) THEN PERFORM pg_notify('${CHANNEL}', tg_table_name); END IF; RETURN NULL; END $$;
    ${TIDE_TABLES.map(
      (table) => `
        CREATE OR REPLACE TRIGGER tide_inserted AFTER INSERT ON ${table} REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION tide_written();
        CREATE OR REPLACE TRIGGER tide_updated AFTER UPDATE ON ${table} REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION tide_written();
        CREATE OR REPLACE TRIGGER tide_deleted AFTER DELETE ON ${table} REFERENCING OLD TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION tide_written();`,
    ).join('\n')}
  `);
  return {
    watch: (tables, listener) => {
      const ending = db.listen(CHANNEL, (table) => {
        if (tables.includes(table)) listener.changed();
      });
      void ending.then(() => listener.hearing(true));
      return () => void ending.then((unlisten) => unlisten());
    },
  };
};

const counted = (pool: TidePool): { pool: TidePool; queries: () => number } => {
  let queries = 0;
  return {
    queries: () => queries,
    pool: {
      query: (text, values) => {
        queries += 1;
        return pool.query(text, values);
      },
      transaction: (fn) =>
        pool.transaction!((tx) =>
          fn({
            query: (text, values) => {
              queries += 1;
              return tx.query(text, values);
            },
          }),
        ),
    },
  };
};

const onPayment: ReflexInput = {
  id: 'receipt.send',
  intent: 'Send a receipt when a payment is recorded.',
  on: { fact: { entity: 'payments', op: 'insert' } },
  effect: { name: 'mail', input: { invoice: { $ref: '$.fact.row.invoice_id' } } },
};

describe('a driver told by the database what another process wrote', () => {
  it('runs a fact another process ingested within two seconds, with no beat', async () => {
    const { db, pool } = await database.emptied();
    const changes = await told(db);
    const sent: unknown[] = [];
    const here = createTide({ store: createTideStore(pool), transform: testTransform, effects: { mail: { run: (input) => (sent.push(input), { ok: true }) } } });
    const there = createTide({ store: createTideStore(pool), transform: testTransform, effects: { mail: { run: () => ({ ok: true }) } } });
    await here.load([onPayment], { at: Date.now() });
    await there.load([onPayment], { at: Date.now() });
    const driver = createTideDriver({ tide: here, changes });
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await there.ingest({ kind: 'write', entity: 'payments', op: 'insert', row: { invoice_id: 'inv_1' }, at: Date.now() });
      const ingested = Date.now();
      await vi.waitFor(() => expect(sent).toEqual([{ invoice: 'inv_1' }]), { timeout: 2_000, interval: 5 });
      expect(Date.now() - ingested).toBeLessThan(2_000);
    } finally {
      await driver.stop();
    }
  });

  it('two processes with different definitions of one clock, and facts no reflex matches, settle, and then send nothing', async () => {
    const { db, pool } = await database.emptied();
    const changes = await told(db);
    const at = (time: string): ReflexInput => ({ id: 'report.daily', intent: 'Send the daily report.', on: { clock: { every: 'day', at: time, tz: 'UTC' } }, effect: { name: 'mail' } });
    let advances = 0;
    const counting = (tide: ReturnType<typeof createTide>): ReturnType<typeof createTide> => ({ ...tide, advance: (options) => ((advances += 1), tide.advance(options)) });
    const tides = [at('09:00'), at('10:00')].map(() => createTide({ store: createTideStore(pool), transform: testTransform, effects: { mail: { run: () => ({ ok: true }) } } }));
    await tides[0]!.load([at('09:00')], { at: Date.now() });
    await tides[1]!.load([at('10:00')]);
    const drivers = tides.map((tide) => createTideDriver({ tide: counting(tide), changes }));
    try {
      await Promise.all(drivers.map((driver) => driver.wake()));
      for (let i = 0; i < 5; i += 1) await tides[i % 2]!.ingest({ kind: 'write', entity: 'notes', op: 'insert', row: {}, at: Date.now() });
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      const asked = () => drivers.reduce((sum, driver) => sum + driver.report().asked, 0);
      const [advanced, askedBefore] = [advances, asked()];
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect([advances - advanced, asked() - askedBefore]).toEqual([0, 0]);
    } finally {
      await Promise.all(drivers.map((driver) => driver.stop()));
    }
  });

  it('left alone for three real seconds with nothing due, sends no query', async () => {
    const { db, pool } = await database.emptied();
    const changes = await told(db);
    const store = counted(pool);
    const tide = createTide({ store: createTideStore(store.pool), transform: testTransform, effects: { mail: { run: () => ({ ok: true }) } } });
    await tide.load([onPayment], { at: Date.now() });
    const driver = createTideDriver({ tide, changes });
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const before = store.queries();
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(store.queries() - before).toBe(0);
    } finally {
      await driver.stop();
    }
  });
});
