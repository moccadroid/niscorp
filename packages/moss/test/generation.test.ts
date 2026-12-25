import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { UNHEARD_POLL_MS, createGeneration as created } from '../src/artifactory/generation';
import type { Pointer } from '../src/artifactory/generation';

const fakePool = (start = 0): Pointer & { poke: () => number; value: () => number } => {
  let n = start;
  return {
    read: async () => n,
    move: async (from) => {
      if (n !== from) return false;
      n += 1;
      return true;
    },
    poke: () => (n += 1),
    value: () => n,
  };
};

// While the database is not heard, the pointer is looked at on a timer, and the clock is the test's: `looks(n)` moves
// it on by n poll intervals, each run to its end.
const EVERY_MS = UNHEARD_POLL_MS;
const createGeneration = (pointer: Pointer, ctx: Parameters<typeof created>[1] & { polled?: false }): ReturnType<typeof created> => {
  const generation = created(pointer, { onMoved: ctx.onMoved });
  if (ctx.polled !== false) generation.told.hearing(false);
  return generation;
};
const looks = (count: number): Promise<unknown> => vi.advanceTimersByTimeAsync(count * EVERY_MS);
const settled = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('generation pointer', () => {
  it('the first read establishes a baseline rather than reporting a move', async () => {
    let moves = 0;
    const gen = createGeneration(fakePool(7), { onMoved: () => void (moves += 1), polled: false });
    await settled();
    expect(moves).toBe(0);
    expect(gen.current()).toBe(7);
    gen.stop();
  });

  it('another process moving the pointer is observed exactly once per move', async () => {
    const pool = fakePool();
    let moves = 0;
    const gen = createGeneration(pool, { onMoved: () => void (moves += 1) });
    await settled();
    expect(moves).toBe(0);

    pool.poke();
    await looks(1);
    expect(moves).toBe(1);

    await looks(10);
    expect(moves).toBe(1);
    gen.stop();
  });

  it('a process does not react to its own bump', async () => {
    const pool = fakePool();
    let moves = 0;
    const gen = createGeneration(pool, { onMoved: () => void (moves += 1) });
    await settled();

    gen.bump();
    await looks(3);
    expect(pool.value()).toBe(1);
    expect(moves).toBe(0);
    expect(gen.current()).toBe(1);
    gen.stop();
  });

  it('a pointer it cannot read is loud, not silent', async () => {
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args[0]);
    const broken: Pointer = {
      read: async () => {
        throw new Error('relation "moss_generation" does not exist');
      },
      move: async () => false,
    };
    const gen = createGeneration(broken, { onMoved: () => undefined, polled: false });
    await settled();
    console.error = original;
    expect(errors.some((e) => String(e).includes('may be serving stale resolutions'))).toBe(true);
    gen.stop();
  });

  it('a move it could not follow is said to be that, and is followed at the next look', async () => {
    const pool = fakePool();
    const errors: string[] = [];
    const told: string[] = [];
    const original = console.error;
    const originalLog = console.log;
    console.error = (...args: unknown[]) => errors.push(String(args[0]));
    console.log = (...args: unknown[]) => told.push(String(args[0]));
    let tries = 0;
    let followed = 0;
    const gen = createGeneration(pool, {
      onMoved: () => {
        tries += 1;
        if (tries === 1) throw new Error('the database blinked');
        followed += 1;
      },
    });
    try {
      await settled();
      pool.poke();
      await looks(1);
      expect([tries, followed, gen.current()]).toEqual([1, 0, 0]);
      await looks(1);
      expect([tries, followed, gen.current()]).toEqual([2, 1, 1]);
      await looks(5);
      expect(tries).toBe(2);
    } finally {
      gen.stop();
      console.error = original;
      console.log = originalLog;
    }

    expect(errors.filter((line) => line.includes('could not follow'))).toHaveLength(1);
    expect(errors.filter((line) => line.includes('could not read'))).toEqual([]);
    expect(told).toEqual(['[moss:generation] followed the generation pointer to 1, after 1 look that failed — this process serves what the rows say again']);
  });

  it('a move that cannot be followed is said when it first fails, again when what it says changes, and once when it is followed', async () => {
    const pool = fakePool();
    const said: string[] = [];
    const originals = { error: console.error, log: console.log };
    console.error = (...args: unknown[]) => void said.push(String(args[0]));
    console.log = (...args: unknown[]) => void said.push(String(args[0]));
    const notFollowed = (): string[] => said.filter((line) => line.includes('could not follow'));
    const recovered = (): string[] => said.filter((line) => line.includes('[moss:generation]') && line.includes('followed') && !line.includes('could not'));
    let why: string | undefined = 'a set this process refuses';
    let tries = 0;
    const gen = createGeneration(pool, {
      onMoved: () => {
        tries += 1;
        if (why !== undefined) throw new Error(why);
      },
    });
    try {
      await settled();
      pool.poke();
      await looks(3);
      expect(tries).toBe(3);
      expect(notFollowed()).toHaveLength(1);
      expect(notFollowed()[0]).toContain('a set this process refuses');
      expect(gen.current()).toBe(0);

      why = 'the database is out of reach';
      await looks(3);
      expect(tries).toBe(6);
      expect(notFollowed()).toHaveLength(2);
      expect(notFollowed()[1]).toContain('the database is out of reach');

      pool.poke();
      await looks(3);
      expect(tries).toBe(9);
      expect(notFollowed()).toHaveLength(3);
      expect(notFollowed()[2]).toContain('0 → 2');
      expect(recovered()).toEqual([]);

      why = undefined;
      await looks(1);
      expect(gen.current()).toBe(2);
      expect(recovered()).toHaveLength(1);
      expect(tries).toBe(10);
      await looks(20);
      expect(tries).toBe(10);
      expect(notFollowed()).toHaveLength(3);
      expect(recovered()).toHaveLength(1);
    } finally {
      gen.stop();
      console.error = originals.error;
      console.log = originals.log;
    }
  });

  it('a read that fails is said when it first fails, again when it fails another way, and once when it works again', async () => {
    const pool = fakePool(4);
    const errors: string[] = [];
    const told: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => void errors.push(String(line)));
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => void told.push(String(line)));
    let why: string | undefined = 'the database went away';
    let reads = 0;
    const gen = createGeneration(
      {
        ...pool,
        read: async () => {
          reads += 1;
          if (why !== undefined) throw new Error(why);
          return pool.value();
        },
      },
      { onMoved: () => undefined },
    );
    try {
      await settled();
      await looks(4);
      expect(reads).toBe(5);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('[moss:generation] could not read the generation pointer');
      expect(errors[0]).toContain('the database went away');

      why = 'too many connections';
      await looks(3);
      expect(reads).toBe(8);
      expect(errors).toHaveLength(2);
      expect(errors[1]).toContain('too many connections');
      expect(told).toEqual([]);

      why = undefined;
      await looks(5);
      expect(gen.current()).toBe(4);
      expect(errors).toHaveLength(2);
      expect(told).toEqual(['[moss:generation] read the generation pointer again, after 8 looks that failed']);

      why = 'too many connections';
      await looks(1);
      expect(errors).toHaveLength(3);
      why = undefined;
      await looks(1);
      expect(told[1]).toBe('[moss:generation] read the generation pointer again, after 1 look that failed');
    } finally {
      gen.stop();
      vi.restoreAllMocks();
    }
  });

  it('heard, a read that fails is made again a minute later, and is one line however often it fails the same way', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let failing = true;
    let reads = 0;
    const gen = createGeneration(
      {
        read: async () => {
          reads += 1;
          if (failing) throw new Error('the database went away');
          return 2;
        },
        move: async () => true,
      },
      { onMoved: () => undefined, polled: false },
    );
    try {
      gen.told.hearing(true);
      await settled();
      await looks(5);
      const failed = reads;
      expect(failed).toBeGreaterThan(4);
      expect(errors).toHaveBeenCalledTimes(1);
      failing = false;
      await looks(1);
      expect(gen.current()).toBe(2);
      await looks(5);
      expect(reads).toBe(failed + 1);
    } finally {
      gen.stop();
      vi.restoreAllMocks();
    }
  });

  describe('the first looks failed, so what moved meanwhile is not known', () => {
    const unreadable = (start: number) => {
      const pool = fakePool(start);
      const state = { failing: true };
      const pointer: Pointer = {
        ...pool,
        read: async () => {
          if (state.failing) throw new Error('the database went away');
          return pool.value();
        },
      };
      return { pool, pointer, state };
    };
    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('the first read that works is followed once, and is where it counts from', async () => {
      const { pool, pointer, state } = unreadable(3);
      let followed = 0;
      const gen = createGeneration(pointer, { onMoved: () => void (followed += 1) });
      await looks(2);
      pool.poke();
      state.failing = false;
      await looks(1);
      expect([followed, gen.current()]).toEqual([1, 4]);
      await looks(5);
      expect(followed).toBe(1);
      gen.stop();
    });

    it('one that could not be followed is followed at a later look, and is not said to be a move', async () => {
      const { pointer, state } = unreadable(3);
      let tries = 0;
      const gen = createGeneration(pointer, {
        onMoved: () => {
          tries += 1;
          if (tries < 3) throw new Error('not now');
        },
      });
      await looks(1);
      vi.mocked(console.error).mockClear();
      state.failing = false;
      await looks(1);
      expect([tries, gen.current()]).toEqual([1, -1]);
      await looks(5);
      expect([tries, gen.current()]).toEqual([3, 3]);
      const said = vi.mocked(console.error).mock.calls.map(([line]) => String(line));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('the generation pointer is at 3 and may have moved while it could not be read, and this process could not follow it: not now');
      gen.stop();
    });

    it('its own move does not pass over what it may have missed', async () => {
      const { pool, pointer, state } = unreadable(3);
      let followed = 0;
      const gen = createGeneration(pointer, { onMoved: () => void (followed += 1) });
      await settled();
      pool.poke();
      state.failing = false;
      gen.bump();
      await settled();
      expect([pool.value(), followed, gen.current()]).toEqual([5, 0, -1]);
      await looks(5);
      expect([followed, gen.current()]).toEqual([1, 5]);
      gen.stop();
    });
  });

  it('a move that is followed at once says nothing', async () => {
    const pool = fakePool();
    const said: string[] = [];
    const originals = { error: console.error, log: console.log };
    console.error = (...args: unknown[]) => void said.push(String(args[0]));
    console.log = (...args: unknown[]) => void said.push(String(args[0]));
    const gen = createGeneration(pool, { onMoved: () => undefined });
    try {
      await settled();
      pool.poke();
      await looks(1);
      expect(gen.current()).toBe(1);
      expect(said).toEqual([]);
    } finally {
      gen.stop();
      console.error = originals.error;
      console.log = originals.log;
    }
  });

  it('its own bump does not pass over a move another process made first', async () => {
    const pool = fakePool();
    let moves = 0;
    const gen = createGeneration(pool, { onMoved: () => void (moves += 1) });
    await settled();

    pool.poke();
    gen.bump();
    await settled();
    expect(pool.value()).toBe(2);
    expect(gen.current()).toBe(0);
    expect(moves).toBe(0);

    await looks(1);
    expect(moves).toBe(1);
    expect(gen.current()).toBe(2);
    await looks(5);
    expect(moves).toBe(1);
    gen.stop();
  });

  it('stopping ends the polling', async () => {
    const pool = fakePool();
    let moves = 0;
    const gen = createGeneration(pool, { onMoved: () => void (moves += 1) });
    await settled();
    gen.stop();
    pool.poke();
    await looks(20);
    expect(moves).toBe(0);
  });

  it('stopping waits for a read already out', async () => {
    let release = (): void => {};
    let reads = 0;
    const gen = createGeneration(
      { read: () => ((reads += 1), reads === 1 ? Promise.resolve(0) : new Promise<number>((resolve) => (release = () => resolve(0)))), move: async () => true },
      { onMoved: () => undefined, polled: false },
    );
    gen.told.hearing(true);
    await settled();
    gen.told.changed();
    await settled();
    expect(reads).toBe(2);
    let stopped = false;
    const stopping = gen.stop().then(() => void (stopped = true));
    await settled();
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
  });

  it('stopping waits for a move of the pointer already out', async () => {
    let release = (): void => {};
    const gen = createGeneration({ read: async () => 0, move: () => new Promise<boolean>((resolve) => (release = () => resolve(true))) }, { onMoved: () => undefined, polled: false });
    await settled();
    gen.bump();
    await settled();
    let stopped = false;
    const stopping = gen.stop().then(() => void (stopped = true));
    await settled();
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
  });

  it('heard, it is read when the database tells of a write to it, and at no minute', async () => {
    const pool = fakePool();
    let moves = 0;
    const gen = createGeneration(pool, { onMoved: () => void (moves += 1), polled: false });
    gen.told.hearing(true);
    await settled();
    pool.poke();
    await looks(5);
    expect(moves).toBe(0);
    gen.told.changed();
    await settled();
    expect(moves).toBe(1);
    gen.stop();
  });

  it('heard again after a time it was not, it stops the minute and reads once', async () => {
    let reads = 0;
    const gen = createGeneration({ read: async () => (reads += 1, 0), move: async () => true }, { onMoved: () => undefined });
    await looks(2);
    expect(reads).toBe(3);
    gen.told.hearing(true);
    await looks(5);
    expect(reads).toBe(4);
    gen.stop();
  });

  it('heard, a move it could not follow is looked at again a minute later, and not after it was followed', async () => {
    const pool = fakePool();
    let fails = 1;
    let moves = 0;
    const gen = createGeneration(pool, {
      onMoved: () => {
        moves += 1;
        if (fails > 0) {
          fails -= 1;
          throw new Error('not now');
        }
      },
      polled: false,
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    gen.told.hearing(true);
    await settled();
    pool.poke();
    gen.told.changed();
    await settled();
    expect([moves, gen.current()]).toEqual([1, 0]);
    await looks(1);
    expect([moves, gen.current()]).toEqual([2, 1]);
    await looks(5);
    expect(moves).toBe(2);
    gen.stop();
  });

  it('told of a write while a read is out, it reads again after it: the read out may have come before the move', async () => {
    const pool = fakePool();
    let release = (): void => {};
    let paused = false;
    let moves = 0;
    const gen = createGeneration(
      {
        ...pool,
        read: async () => {
          const n = pool.value();
          if (paused) await new Promise<void>((resolve) => (release = resolve));
          return n;
        },
      },
      { onMoved: () => void (moves += 1), polled: false },
    );
    await settled();
    paused = true;
    gen.told.changed();
    await settled();
    paused = false;
    pool.poke();
    gen.told.changed();
    release();
    await settled();
    expect(moves).toBe(1);
    gen.stop();
  });
});
