import { afterEach, describe, it, expect, vi } from 'vitest';
import { createMemoryStore, createTide, createTideDriver } from '../src/index';
import type { AdvanceReport, Tide, TideChanges } from '../src/index';
import { testTransform } from './support';

const idle: AdvanceReport = {
  now: 0,
  succeeded: 0,
  failed: 0,
  retrying: 0,
  materialized: 0,
  skippedOccurrences: 0,
  factsMatched: 0,
  runsCreated: 0,
  tasksCreated: 0,
  executed: 0,
  reclaimed: 0,
  runsSettled: 0,
  parked: 0,
};

const heldEngine = (): { tide: Tide; releaseAdvance: () => void; failNextDue: (error: Error) => void; nextDueAsked: Promise<void> } => {
  let releaseAdvance = (): void => {};
  let failNextDue = (_error: Error): void => {};
  let asked = (): void => {};
  const nextDueAsked = new Promise<void>((resolve) => {
    asked = resolve;
  });
  const engine = {
    advance: () =>
      new Promise<AdvanceReport>((resolve) => {
        releaseAdvance = () => resolve(idle);
      }),
    nextDue: () =>
      new Promise<number | undefined>((_resolve, reject) => {
        failNextDue = reject;
        asked();
      }),
  };
  return { tide: engine as unknown as Tide, releaseAdvance: () => releaseAdvance(), failNextDue: (error) => failNextDue(error), nextDueAsked };
};

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};
process.on('unhandledRejection', onUnhandled);
afterEach(() => {
  unhandled.length = 0;
  vi.useRealTimers();
});

// Node reports a rejection nobody handled once the turn it happened in is over, so one turn
// later it has been reported or it never will be.
const aTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('stopping the tide driver', () => {
  it('stop resolves only once the drain in flight has finished', async () => {
    const engine = heldEngine();
    const driver = createTideDriver({ tide: engine.tide });
    void driver.wake();
    let stopped = false;
    const stopping = driver.stop().then(() => {
      stopped = true;
    });
    await aTurn();
    expect(stopped).toBe(false);
    engine.releaseAdvance();
    await stopping;
    expect(stopped).toBe(true);
  });

  it('a next-due read failing because the store closed under it is swallowed — no unhandled rejection', async () => {
    const engine = heldEngine();
    const driver = createTideDriver({ tide: engine.tide });
    void driver.wake();
    engine.releaseAdvance();
    await engine.nextDueAsked;
    const stopping = driver.stop();
    engine.failNextDue(new Error('PGlite is closed'));
    await stopping;
    await aTurn();
    expect(unhandled).toEqual([]);
  });
});

const TOO_LONG_FOR_A_TIMER = 2 ** 31 + 60_000;

const countedEngine = (nextDue: Tide['nextDue']): { tide: Tide; advances: () => number; advancedAt: () => readonly number[] } => {
  const real = createTide({ store: createMemoryStore(), transform: testTransform });
  const at: number[] = [];
  const tide: Tide = {
    ...real,
    advance: async (options) => {
      at.push(options?.now ?? Date.now());
      return real.advance(options);
    },
    nextDue,
  };
  return { tide, advances: () => at.length, advancedAt: () => at };
};

const FIVE_MINUTES = 300_000;

// What the database tells: `write()` is a commit to one of tide's tables, `hear(heard)` whether it is told at all.
const database = (): { changes: TideChanges; write: () => void; hear: (heard: boolean) => void; watched: () => readonly string[] | undefined } => {
  let listener: { changed: () => void; hearing: (heard: boolean) => void } | undefined;
  let tables: readonly string[] | undefined;
  return {
    changes: {
      watch: (watched, heard) => {
        tables = watched;
        listener = heard;
        return () => {
          listener = undefined;
          tables = undefined;
        };
      },
    },
    write: () => listener?.changed(),
    hear: (heard) => listener?.hearing(heard),
    watched: () => tables,
  };
};

describe('a delay longer than a timer can hold', () => {
  const A_MINUTE = 60_000;

  it('a next due instant a month off is waited for, not woken for every millisecond', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const due = started + TOO_LONG_FOR_A_TIMER;
    const engine = countedEngine(async () => due);
    const driver = createTideDriver({ tide: engine.tide });
    await driver.wake();
    expect(engine.advances()).toBe(1);
    await vi.advanceTimersByTimeAsync(A_MINUTE);
    expect(engine.advances()).toBe(1);
    await vi.advanceTimersByTimeAsync(TOO_LONG_FOR_A_TIMER - A_MINUTE);
    expect(engine.advancedAt()).toEqual([started, due]);
    await driver.stop();
  });
});

describe('told by the database what was written', () => {
  it("watches tide's tables, asks what is due when one is written, and asks nothing on a clock", async () => {
    vi.useFakeTimers();
    let asked = 0;
    let due: number | undefined;
    const engine = countedEngine(async () => (asked += 1, due));
    const db = database();
    const driver = createTideDriver({ tide: engine.tide, changes: db.changes });
    expect(db.watched()).toEqual(['tide_fact', 'tide_run', 'tide_work', 'tide_reflex_state']);
    db.hear(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toBe(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect([asked, engine.advances()]).toEqual([1, 0]);
    due = Date.now();
    db.write();
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.advances()).toBeGreaterThan(0);
    await driver.stop();
    expect(db.watched()).toBeUndefined();
  });

  it('while the database is not heard, asks every five minutes; heard again, once, and then on no clock', async () => {
    vi.useFakeTimers();
    let asked = 0;
    const engine = countedEngine(async () => (asked += 1, undefined));
    const db = database();
    const driver = createTideDriver({ tide: engine.tide, changes: db.changes });
    db.hear(false);
    await vi.advanceTimersByTimeAsync(3 * FIVE_MINUTES);
    expect(asked).toBe(3);
    db.hear(true);
    await vi.advanceTimersByTimeAsync(3 * FIVE_MINUTES);
    expect(asked).toBe(4);
    db.write();
    await vi.advanceTimersByTimeAsync(0);
    expect(driver.report()).toEqual({ told: 1, heard: 1, timerRuns: 3, timerRunsSaved: 3, asked: 5, advances: 0 });
    await driver.stop();
  });

  it('writes told while it asks are one more question after it, not one each', async () => {
    vi.useFakeTimers();
    const answers: ((due: number | undefined) => void)[] = [];
    const engine = countedEngine(() => new Promise((resolve) => void answers.push(resolve)));
    const db = database();
    const driver = createTideDriver({ tide: engine.tide, changes: db.changes });
    db.write();
    for (let written = 0; written < 10; written += 1) db.write();
    await vi.advanceTimersByTimeAsync(0);
    expect(answers).toHaveLength(1);
    answers[0]?.(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(answers).toHaveLength(2);
    answers[1]?.(undefined);
    await driver.stop();
  });
});

describe('the beat while nothing tells', () => {
  it('advances only when something is due by then', async () => {
    vi.useFakeTimers();
    let due: number | undefined;
    const engine = countedEngine(async () => due);
    const driver = createTideDriver({ tide: engine.tide });
    await vi.advanceTimersByTimeAsync(3 * FIVE_MINUTES);
    expect(engine.advances()).toBe(0);
    due = Date.now() + 60 * 60_000;
    await vi.advanceTimersByTimeAsync(3 * FIVE_MINUTES);
    expect(engine.advances()).toBe(0);
    due = Date.now();
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
    expect(engine.advances()).toBeGreaterThan(0);
    await driver.stop();
  });

  it('asks again within seconds when the question after a drain failed, though the database is heard', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const start = Date.now();
    const due = start + 450_000;
    let asked = 0;
    const engine = countedEngine(async () => {
      asked += 1;
      if (asked === 1) return start + 1_000;
      if (asked === 2) throw new Error('the pool timed out');
      return due;
    });
    const db = database();
    const driver = createTideDriver({ tide: engine.tide, changes: db.changes });
    db.hear(true);
    await vi.advanceTimersByTimeAsync(450_500);
    expect(engine.advancedAt()).toHaveLength(3);
    expect(engine.advancedAt()[1]).toBeLessThanOrEqual(start + 5_000);
    expect(engine.advancedAt()[2]).toBe(due);
    await driver.stop();
  });

  it('does not set the timer from an answer older than a wake that came while it asked', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const answers: ((due: number | undefined) => void)[] = [];
    const engine = countedEngine(() => new Promise((resolve) => void answers.push(resolve)));
    const driver = createTideDriver({ tide: engine.tide });
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
    expect(answers).toHaveLength(1);
    void driver.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(answers).toHaveLength(2);
    answers[1]?.(start + 330_000);
    await vi.advanceTimersByTimeAsync(0);
    answers[0]?.(start + 86_400_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(engine.advancedAt()).toContain(start + 330_000);
    for (const answer of answers) answer(undefined);
    await driver.stop();
  });

  it('does not let an answer to an older question undo the timer a newer one set', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const answers: ((due: number | undefined) => void)[] = [];
    const engine = countedEngine(() => new Promise((resolve) => void answers.push(resolve)));
    const db = database();
    const driver = createTideDriver({ tide: engine.tide, changes: db.changes });
    db.hear(true);
    await vi.advanceTimersByTimeAsync(0);
    answers[0]?.(undefined);
    void driver.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(answers).toHaveLength(2);
    db.write();
    await vi.advanceTimersByTimeAsync(0);
    expect(answers).toHaveLength(3);
    answers[2]?.(start + 60_000);
    await vi.advanceTimersByTimeAsync(0);
    answers[1]?.(undefined);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(engine.advancedAt()).toContain(start + 60_000);
    for (const answer of answers) answer(undefined);
    await driver.stop();
  });

  it('stop waits for a beat still asking what is due', async () => {
    vi.useFakeTimers();
    let answer = (_due: number | undefined): void => {};
    const engine = countedEngine(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const driver = createTideDriver({ tide: engine.tide });
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
    let stopped = false;
    const stopping = driver.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    answer(undefined);
    await stopping;
    expect(stopped).toBe(true);
  });
});

describe('work due that an advance cannot progress', () => {
  it('is tried again after a second, then twice as long each time, five minutes at the most', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const engine = countedEngine(async () => started);
    const driver = createTideDriver({ tide: engine.tide });
    await driver.wake();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    const waits = engine.advancedAt().slice(1).map((at, i) => at - (engine.advancedAt()[i] ?? 0));
    expect(waits.slice(0, 5)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
    expect(Math.max(...waits)).toBe(FIVE_MINUTES);
    await driver.stop();
  });

  it('told of writes meanwhile, waits for its retry: another process advancing in vain tells it at every advance', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const engine = countedEngine(async () => started);
    const db = database();
    const driver = createTideDriver({ tide: engine.tide, changes: db.changes });
    db.hear(true);
    await vi.advanceTimersByTimeAsync(0);
    for (let write = 0; write < 40; write += 1) {
      db.write();
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(engine.advances()).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(engine.advances()).toBe(2);
    await driver.stop();
  });
});

describe('advances that move nothing', () => {
  it('that fail, are tried later and later, not once a millisecond', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let advances = 0;
    const tide = {
      ...countedEngine(async () => Date.now()).tide,
      advance: async () => {
        advances += 1;
        throw new Error('permission denied for table tide_reflex_state');
      },
    } satisfies Tide;
    const driver = createTideDriver({ tide });
    await driver.wake();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(advances).toBeLessThanOrEqual(5);
    await driver.stop();
  });

  it('when their timer fires a little before the due time, set it again rather than wait a second', async () => {
    vi.useFakeTimers();
    const due = Date.now() + 60_000;
    let moved = false;
    const tide = {
      ...countedEngine(async () => undefined).tide,
      nextDue: async () => (moved ? undefined : due),
      advance: async (options) => {
        if ((options?.now ?? 0) < due || moved) return idle;
        moved = true;
        return { ...idle, materialized: 1 };
      },
    } satisfies Tide;
    const driver = createTideDriver({ tide, now: () => (Date.now() >= due - 10 ? Date.now() - 2 : Date.now()) });
    await driver.wake();
    await vi.advanceTimersByTimeAsync(60_100);
    expect(moved).toBe(true);
    await driver.stop();
  });

  it('end their wait once a question finds nothing due, so work due soon after runs on time', async () => {
    vi.useFakeTimers();
    let due: number | undefined = Date.now();
    const advancedAt: number[] = [];
    const tide = {
      ...countedEngine(async () => undefined).tide,
      nextDue: async () => due,
      advance: async () => {
        advancedAt.push(Date.now());
        return idle;
      },
    } satisfies Tide;
    const db = database();
    const driver = createTideDriver({ tide, changes: db.changes });
    db.hear(true);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    due = undefined;
    db.write();
    await vi.advanceTimersByTimeAsync(0);
    const soon = Date.now() + 5_000;
    due = soon;
    db.write();
    await vi.advanceTimersByTimeAsync(5_100);
    expect(advancedAt.at(-1)).toBe(soon);
    await driver.stop();
  });

  it('when nothing was due, leave the next due time where it was', async () => {
    vi.useFakeTimers();
    const due = Date.now() + 120_000;
    const advancedAt: number[] = [];
    const tide = {
      ...countedEngine(async () => undefined).tide,
      ingest: async () => ({}) as Awaited<ReturnType<Tide['ingest']>>,
      nextDue: async () => due,
      advance: async () => {
        advancedAt.push(Date.now());
        return idle;
      },
    } satisfies Tide;
    const driver = createTideDriver({ tide });
    for (let i = 0; i < 10; i += 1) {
      await driver.ingest({ kind: 'note.saved' } as never);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await vi.advanceTimersByTimeAsync(due - Date.now() + 100);
    expect(advancedAt.filter((at) => at >= due).length).toBeGreaterThan(0);
    await driver.stop();
  });


});

describe('the retention sweep', () => {
  it('runs once a day, and stop waits for one still deleting', async () => {
    vi.useFakeTimers();
    let sweeps = 0;
    let swept = (): void => {};
    const engine = countedEngine(async () => undefined);
    const tide: Tide = { ...engine.tide, sweep: () => (sweeps += 1, new Promise((resolve) => (swept = () => resolve(0)))) };
    const driver = createTideDriver({ tide, retention: { runs: 60_000 } });
    await vi.advanceTimersByTimeAsync(24 * 3_600_000 - 1);
    expect(sweeps).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sweeps).toBe(1);
    let stopped = false;
    const stopping = driver.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    swept();
    await stopping;
    expect(stopped).toBe(true);
  });
});

describe('the clock the driver hands to advance', () => {
  it('is its own `now`, read again each time it is asked', async () => {
    let current = 1_000;
    const clocks: number[] = [];
    const real = createTide({ store: createMemoryStore(), transform: testTransform });
    const tide: Tide = {
      ...real,
      advance: async (options) => {
        current += 5;
        clocks.push(options.clock?.() ?? Number.NaN);
        return real.advance(options);
      },
    };
    const driver = createTideDriver({ tide, now: () => current });
    await driver.wake();
    await driver.stop();
    expect(clocks).toEqual([1_005]);
  });
});
