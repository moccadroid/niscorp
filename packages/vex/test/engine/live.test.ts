import { describe, it, expect, vi, afterEach } from 'vitest';
import { createLiveRows } from '../../src/engine/live.js';
import type { LiveRowsEvent, RowsSource } from '../../src/engine/live.js';
import type { Row } from '../../src/adapters/adapter.types.js';

const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const sourceOf = (tables: string[], answer: () => Row[]): RowsSource & { calls: () => number } => {
  let calls = 0;
  return {
    tables,
    fetch: async () => {
      calls += 1;
      return answer();
    },
    calls: () => calls,
  };
};

const flush = async (ms = 20): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};

afterEach(() => {
  vi.useRealTimers();
});

describe('live rows — reading', () => {
  it('answers a repeat from the cache, and a new version from the database', async () => {
    const live = createLiveRows();
    let rows: Row[] = [{ id: 1 }];
    const source = sourceOf(['members'], () => rows);
    expect(await live.read('k', source)).toEqual([{ id: 1 }]);
    expect(await live.read('k', source)).toEqual([{ id: 1 }]);
    expect(source.calls()).toBe(1);

    rows = [{ id: 2 }];
    live.invalidate(['members']);
    expect(await live.read('k', source)).toEqual([{ id: 2 }]);
    expect(source.calls()).toBe(2);
    expect(live.stats()).toMatchObject({ hits: 1, misses: 2, entries: 1 });
  });

  it('a write to a table the query does not read leaves it cached', async () => {
    const live = createLiveRows();
    const source = sourceOf(['members'], () => [{ id: 1 }]);
    await live.read('k', source);
    live.invalidate(['houses']);
    await live.read('k', source);
    expect(source.calls()).toBe(1);
  });

  it('simultaneous reads of one key share one fetch', async () => {
    const live = createLiveRows();
    const gate = deferred<Row[]>();
    let calls = 0;
    const source: RowsSource = { tables: ['t'], fetch: () => { calls += 1; return gate.promise; } };
    const both = Promise.all([live.read('k', source), live.read('k', source)]);
    gate.resolve([{ id: 1 }]);
    expect(await both).toEqual([[{ id: 1 }], [{ id: 1 }]]);
    expect(calls).toBe(1);
  });

  it('rows read before a write and landing after it are never served as current', async () => {
    const live = createLiveRows();
    const before = deferred<Row[]>();
    let calls = 0;
    const source: RowsSource = {
      tables: ['t'],
      fetch: () => {
        calls += 1;
        return calls === 1 ? before.promise : Promise.resolve([{ v: 'after' }]);
      },
    };
    const first = live.read('k', source);
    live.invalidate(['t']);
    const second = live.read('k', source);
    before.resolve([{ v: 'before' }]);
    expect(await first).toEqual([{ v: 'before' }]);
    expect(await second).toEqual([{ v: 'after' }]);
    expect(await live.read('k', source)).toEqual([{ v: 'after' }]);
  });

  it('expires stored rows after the TTL', async () => {
    let clock = 0;
    const live = createLiveRows({ ttlMs: 1_000 }, () => {}, () => clock);
    const source = sourceOf(['t'], () => [{ id: 1 }]);
    await live.read('k', source);
    clock = 999;
    await live.read('k', source);
    expect(source.calls()).toBe(1);
    clock = 1_000;
    await live.read('k', source);
    expect(source.calls()).toBe(2);
  });
});

describe('live rows — bounds', () => {
  it('evicts the least recently used when full, and says so', async () => {
    const events: LiveRowsEvent[] = [];
    const live = createLiveRows({ maxEntries: 2 }, (event) => events.push(event));
    const a = sourceOf(['t'], () => [{ id: 'a' }]);
    const b = sourceOf(['t'], () => [{ id: 'b' }]);
    const c = sourceOf(['t'], () => [{ id: 'c' }]);
    await live.read('a', a);
    await live.read('b', b);
    await live.read('a', a);
    await live.read('c', c);
    expect(live.stats()).toMatchObject({ entries: 2, evictions: 1 });
    expect(events).toEqual([expect.objectContaining({ type: 'rows.evict', reason: 'capacity' })]);
    await live.read('a', a);
    expect(a.calls()).toBe(1);
    await live.read('b', b);
    expect(b.calls()).toBe(2);
  });

  it('bounds stored text, and never stores a result bigger than one entry may be', async () => {
    const live = createLiveRows({ maxBytes: 200, maxEntryBytes: 60 });
    const big = sourceOf(['t'], () => [{ text: 'x'.repeat(100) }]);
    await live.read('big', big);
    await live.read('big', big);
    expect(big.calls()).toBe(2);
    expect(live.stats()).toMatchObject({ entries: 0, bytes: 0, oversized: 2 });

    for (const key of ['a', 'b', 'c', 'd', 'e']) await live.read(key, sourceOf(['t'], () => [{ key, pad: 'p'.repeat(20) }]));
    expect(live.stats().bytes).toBeLessThanOrEqual(200);
  });
});

describe('live rows — following', () => {
  it('refetches once per burst of writes and tells followers only when the rows changed', async () => {
    vi.useFakeTimers();
    const live = createLiveRows({ debounceMs: 10 });
    let rows: Row[] = [{ id: 1 }];
    const source = sourceOf(['members'], () => rows);
    const first = await live.read('k', source);
    const delivered: Row[][] = [];
    const controller = new AbortController();
    live.follow('k', source, first, { deliver: (next) => delivered.push(next) }, controller.signal);

    rows = [{ id: 1 }, { id: 2 }];
    for (let i = 0; i < 30; i += 1) live.invalidate(['members']);
    await flush();
    expect(source.calls()).toBe(2);
    expect(delivered).toEqual([[{ id: 1 }, { id: 2 }]]);

    live.invalidate(['members']);
    await flush();
    expect(source.calls()).toBe(3);
    expect(delivered).toHaveLength(1);
    live.stop();
  });

  it('shares one refetch between every follower of a key', async () => {
    vi.useFakeTimers();
    const live = createLiveRows();
    let rows: Row[] = [{ n: 1 }];
    const source = sourceOf(['t'], () => rows);
    const first = await live.read('k', source);
    const seen: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      live.follow('k', source, first, { deliver: () => seen.push(i) }, new AbortController().signal);
    }
    rows = [{ n: 2 }];
    live.invalidate(['t']);
    await flush();
    expect(source.calls()).toBe(2);
    expect(seen).toHaveLength(20);
    expect(live.stats()).toMatchObject({ follows: 1, followers: 20 });
    live.stop();
  });

  it('a follow ends when its last follower aborts', async () => {
    vi.useFakeTimers();
    const live = createLiveRows();
    const source = sourceOf(['t'], () => [{ n: 1 }]);
    const first = await live.read('k', source);
    const one = new AbortController();
    const two = new AbortController();
    live.follow('k', source, first, { deliver: () => {} }, one.signal);
    live.follow('k', source, first, { deliver: () => {} }, two.signal);
    one.abort();
    expect(live.stats()).toMatchObject({ follows: 1, followers: 1 });
    two.abort();
    expect(live.stats()).toMatchObject({ follows: 0, followers: 0 });
    live.invalidate(['t']);
    await flush();
    expect(source.calls()).toBe(1);
  });

  it('a re-check reads nothing again where nothing wrote and who follows reads what they read', async () => {
    vi.useFakeTimers();
    const live = createLiveRows({ ttlMs: 1_000 }, () => {}, () => Date.now());
    let rows: Row[] = [{ n: 1 }];
    const source = sourceOf(['t'], () => rows);
    const first = await live.read('k', source);
    const delivered: Row[][] = [];
    live.follow('k', source, first, { deliver: (next) => delivered.push(next) }, new AbortController().signal);
    rows = [{ n: 2 }];
    await vi.advanceTimersByTimeAsync(5_001);
    expect(source.calls()).toBe(1);
    expect(delivered).toEqual([]);
    live.invalidate(['t']);
    await flush();
    expect(source.calls()).toBe(2);
    expect(delivered).toEqual([[{ n: 2 }]]);
    live.stop();
  });

  it('a refetch that fails keeps the last answer', async () => {
    vi.useFakeTimers();
    const events: LiveRowsEvent[] = [];
    const live = createLiveRows({}, (event) => events.push(event));
    let fail = false;
    const source: RowsSource = {
      tables: ['t'],
      fetch: async () => {
        if (fail) throw new Error('database gone');
        return [{ n: 1 }];
      },
    };
    const first = await live.read('k', source);
    const delivered: Row[][] = [];
    live.follow('k', source, first, { deliver: (next) => delivered.push(next) }, new AbortController().signal);
    fail = true;
    live.invalidate(['t']);
    await flush();
    expect(delivered).toEqual([]);
    expect(events).toContainEqual({ type: 'rows.error', message: 'database gone' });
    live.stop();
  });

  it('a failed re-query names every read still open on those rows, and the error’s code', async () => {
    vi.useFakeTimers();
    const events: LiveRowsEvent[] = [];
    const live = createLiveRows({ ttlMs: Infinity }, (event) => events.push(event));
    let fail = false;
    const source: RowsSource = {
      tables: ['t'],
      fetch: async () => {
        if (fail) throw Object.assign(new Error('gone'), { code: 'ECONNREFUSED' });
        return [{ n: 1 }];
      },
    };
    const rows = await live.read('k', source);
    const closed = new AbortController();
    const open = new AbortController().signal;
    live.follow('k', source, rows, { fingerprint: 'notes/desk', deliver: () => {} }, closed.signal);
    live.follow('k', source, rows, { fingerprint: 'notes/wall', deliver: () => {} }, open);
    live.follow('k', source, rows, { fingerprint: 'notes/wall', deliver: () => {} }, open);
    live.follow('k', source, rows, { fingerprint: 'notes/hall', deliver: () => {} }, open);
    closed.abort();
    fail = true;
    live.invalidate(['t']);
    await flush();
    const gone = { type: 'rows.error', message: 'gone', code: 'ECONNREFUSED' };
    expect(events).toEqual([{ ...gone, fingerprint: 'notes/wall' }, { ...gone, fingerprint: 'notes/hall' }]);
    live.stop();
  });

  it('a follower who joins with rows older than the others know is told the newer ones', async () => {
    vi.useFakeTimers();
    const live = createLiveRows({ ttlMs: 1_000 });
    let value = 'old';
    const slow = deferred<void>();
    const answers = (until: Promise<void>): RowsSource => ({
      tables: ['t'],
      fetch: async () => {
        const read = value;
        await until;
        return [{ value: read }];
      },
    });
    const quick = answers(Promise.resolve());
    const told: unknown[] = [];
    live.follow('k', quick, await live.read('k', quick), { deliver: () => {} }, new AbortController().signal);
    live.invalidate(['t']);
    const joining = live.read('k', answers(slow.promise));
    value = 'new';
    live.invalidate(['t']);
    await flush();
    slow.resolve();
    const rows = await joining;
    expect(rows).toEqual([{ value: 'old' }]);
    live.follow('k', quick, rows, { deliver: (next) => told.push(next) }, new AbortController().signal);
    await flush();
    expect(told).toEqual([[{ value: 'new' }]]);
    live.stop();
  });

  it('the first follower of a read a write overtook is told what was written', async () => {
    vi.useFakeTimers();
    const live = createLiveRows({ ttlMs: 1_000 });
    const before = deferred<Row[]>();
    let calls = 0;
    const source: RowsSource = {
      tables: ['t'],
      fetch: () => {
        calls += 1;
        return calls === 1 ? before.promise : Promise.resolve([{ value: 'new' }]);
      },
    };
    const reading = live.read('k', source);
    live.invalidate(['t']);
    before.resolve([{ value: 'old' }]);
    const told: unknown[] = [];
    live.follow('k', source, await reading, { deliver: (next) => told.push(next) }, new AbortController().signal);
    await flush();
    expect(told).toEqual([[{ value: 'new' }]]);
    live.stop();
  });

  it('a delivery that threw is made again at the next re-check', async () => {
    vi.useFakeTimers();
    const events: LiveRowsEvent[] = [];
    const live = createLiveRows({ ttlMs: 1_000 }, (event) => events.push(event));
    let rows: Row[] = [{ n: 1 }];
    const source = sourceOf(['t'], () => rows);
    const told: Row[][] = [];
    let busy = true;
    const deliver = (next: Row[]): void => {
      if (busy) throw new Error('not now');
      told.push(next);
    };
    live.follow('k', source, await live.read('k', source), { deliver }, new AbortController().signal);
    rows = [{ n: 2 }];
    live.invalidate(['t']);
    await flush();
    expect(events).toContainEqual({ type: 'rows.error', message: 'not now' });
    busy = false;
    await flush(1_001);
    expect(told).toEqual([[{ n: 2 }]]);
    live.stop();
  });

  it('nothing is read after a stop, though a read was on its way', async () => {
    vi.useFakeTimers();
    const live = createLiveRows({ ttlMs: 1_000 });
    let landing = deferred<Row[]>();
    let calls = 0;
    const source: RowsSource = {
      tables: ['t'],
      fetch: () => {
        calls += 1;
        return landing.promise;
      },
    };
    landing.resolve([{ n: 1 }]);
    const first = await live.read('k', source);
    live.follow('k', source, first, { deliver: () => {} }, new AbortController().signal);
    landing = deferred<Row[]>();
    live.invalidate(['t']);
    await flush();
    expect(calls).toBe(2);
    const stopping = live.stop();
    let stopped = false;
    void stopping.then(() => (stopped = true));
    await flush();
    expect(stopped).toBe(false);
    landing.resolve([{ n: 2 }]);
    await flush(10_000);
    expect(stopped).toBe(true);
    expect(calls).toBe(2);
  });

  it('where nothing says what was written, a re-check reads again, and a read slower than the TTL is waited for, not made again beside itself', async () => {
    vi.useFakeTimers();
    const live = createLiveRows({ ttlMs: 100 }, () => {}, () => Date.now(), false);
    let out = 0;
    let most = 0;
    let value = 0;
    const source: RowsSource = {
      tables: ['t'],
      fetch: async () => {
        out += 1;
        most = Math.max(most, out);
        value += 1;
        const read = value;
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        out -= 1;
        return [{ value: read }];
      },
    };
    const reading = live.read('k', source);
    await flush(1_000);
    const told: Row[][] = [];
    live.follow('k', source, await reading, { deliver: (next) => told.push(next) }, new AbortController().signal);
    await flush(3_500);
    expect(most).toBe(1);
    expect(told.length).toBeGreaterThanOrEqual(3);
    live.stop();
  });

  it('a stop waits for a fetch a newer one of the same read overtook', async () => {
    vi.useFakeTimers();
    const live = createLiveRows({ ttlMs: 60_000, debounceMs: 1 });
    const landings = [deferred<Row[]>(), deferred<Row[]>(), deferred<Row[]>()];
    let calls = 0;
    const source: RowsSource = { tables: ['t'], fetch: () => landings[calls++]!.promise };
    const reading = live.read('k', source);
    landings[0]!.resolve([{ n: 0 }]);
    live.follow('k', source, await reading, { deliver: () => {} }, new AbortController().signal);
    live.invalidate(['t']);
    await flush();
    live.invalidate(['t']);
    await flush();
    expect(calls).toBe(3);
    let stopped = false;
    void live.stop().then(() => (stopped = true));
    landings[2]!.resolve([{ n: 2 }]);
    await flush();
    expect(stopped).toBe(false);
    landings[1]!.resolve([{ n: 1 }]);
    await flush();
    expect(stopped).toBe(true);
  });

  it('a write that cannot have changed a read leaves it unread at the re-checks after', async () => {
    vi.useFakeTimers();
    const live = createLiveRows({ ttlMs: 1_000 }, () => {}, () => Date.now());
    const source = sourceOf(['t'], () => [{ n: 1 }]);
    live.follow('k', source, await live.read('k', source), { deliver: () => {} }, new AbortController().signal);
    live.invalidate(['t'], () => false);
    await vi.advanceTimersByTimeAsync(3_001);
    expect(source.calls()).toBe(1);
    live.stop();
  });
});

describe('live rows — very many followers', () => {
  it('asks each of them once per TTL, a part at a time, and is done before the next is due', async () => {
    vi.useFakeTimers();
    const live = createLiveRows({ ttlMs: 1000 });
    const source = sourceOf(['t'], () => [{ id: 1 }]);
    const controller = new AbortController();
    const rows = await live.read('k', source);
    const asked = new Map<number, number>();
    let inOneGo = 0;
    let most = 0;
    for (let n = 0; n < 5000; n += 1) {
      const deliver = (): void => {};
      const again = async (): Promise<{ key: string; source: RowsSource; deliver: () => void }> => {
        asked.set(n, (asked.get(n) ?? 0) + 1);
        if (inOneGo === 0) setTimeout(() => (inOneGo = 0), 0);
        inOneGo += 1;
        most = Math.max(most, inOneGo);
        return { key: 'k', source, deliver };
      };
      live.follow('k', source, rows, { fingerprint: 'k', deliver, again }, controller.signal);
    }
    for (const round of [1, 2, 3]) {
      await flush(round === 1 ? 1600 : 1000);
      expect(asked.size).toBe(5000);
      expect(new Set(asked.values())).toEqual(new Set([round]));
    }
    expect(most).toBeLessThan(600);
    controller.abort();
    await live.stop();
  });

  it('asks nobody who left while they waited their turn', async () => {
    vi.useFakeTimers();
    const live = createLiveRows({ ttlMs: 1000 });
    const source = sourceOf(['t'], () => [{ id: 1 }]);
    const rows = await live.read('k', source);
    let asked = 0;
    const leaving = Array.from({ length: 300 }, () => new AbortController());
    for (const { signal } of leaving) {
      const again = async () => ((asked += 1), { key: 'k', source, deliver: () => {} });
      live.follow('k', source, rows, { deliver: () => {}, again }, signal);
    }
    await flush(1000);
    expect(asked).toBe(100);
    for (const controller of leaving) controller.abort();
    await flush(5000);
    expect(asked).toBe(100);
    await live.stop();
  });

  it('reads the rows once for a write made while they are being asked', async () => {
    vi.useFakeTimers();
    const live = createLiveRows({ ttlMs: 60_000 });
    let rows: Row[] = [{ id: 1 }];
    const source = sourceOf(['t'], () => rows);
    const controller = new AbortController();
    const first = await live.read('k', source);
    const told: Row[][] = [];
    for (let n = 0; n < 600; n += 1) {
      const deliver = (next: Row[]): void => void told.push(next);
      live.follow('k', source, first, { deliver, again: async () => ({ key: 'k', source, deliver }) }, controller.signal);
    }
    await flush(60_000);
    rows = [{ id: 2 }];
    live.invalidate(['t']);
    await flush(30_000);
    expect(live.stats().refreshes).toBe(1);
    expect(told).toHaveLength(600);
    expect(told.every((next) => next[0]?.['id'] === 2)).toBe(true);
    controller.abort();
    await live.stop();
  });

  it('gives who moves to another read its newest rows, not those from the start of the round', async () => {
    vi.useFakeTimers();
    const live = createLiveRows({ ttlMs: 60_000 });
    let day: Row[] = [{ id: 'before' }];
    const today = sourceOf(['t'], () => [{ id: 'today' }]);
    const tomorrow = sourceOf(['t'], () => day);
    const controller = new AbortController();
    const first = await live.read('today', today);
    const told = Array.from({ length: 600 }, (): unknown[] => []);
    for (const mine of told) {
      const deliver = (next: Row[]): void => void mine.push(next[0]?.['id']);
      live.follow('today', today, first, { deliver, again: async () => ({ key: 'tomorrow', source: tomorrow, deliver }) }, controller.signal);
    }
    await flush(60_000);
    day = [{ id: 'after' }];
    live.invalidate(['t']);
    await flush(30_000);
    expect(told[599]).toEqual(['after']);
    expect(told.every((mine) => mine.at(-1) === 'after')).toBe(true);
    controller.abort();
    await live.stop();
  });

  it('gives who is asked late what was read since, where the read failed at the start of the round', async () => {
    vi.useFakeTimers();
    const live = createLiveRows({ ttlMs: 60_000 });
    let isDown = true;
    const today = sourceOf(['t'], () => [{ id: 'today' }]);
    const tomorrow: RowsSource = { tables: ['t'], fetch: async () => (isDown ? Promise.reject(new Error('down')) : [{ id: 'tomorrow' }]) };
    const controller = new AbortController();
    const first = await live.read('today', today);
    const told = Array.from({ length: 600 }, (): unknown[] => []);
    for (const mine of told) {
      const deliver = (next: Row[]): void => void mine.push(next[0]?.['id']);
      live.follow('today', today, first, { deliver, again: async () => ({ key: 'tomorrow', source: tomorrow, deliver }) }, controller.signal);
    }
    await flush(60_000);
    isDown = false;
    live.invalidate(['t']);
    await flush(30_000);
    expect(told.every((mine) => mine.at(-1) === 'tomorrow')).toBe(true);
    controller.abort();
    await live.stop();
  });
});
