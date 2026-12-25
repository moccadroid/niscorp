import { countMechanism } from '../liveness';
import type { MechanismReport } from '../liveness';

export type Pointer = {
  read: () => Promise<number>;
  move: (from: number) => Promise<boolean>;
};

// What the database tells of the pointer's table: `changed` when it was written, `hearing` whether it is told at all.
export type PointerTold = { changed: () => void; hearing: (heard: boolean) => void };

export type Generation = {
  bump: () => void;
  current: () => number;
  told: PointerTold;
  report: () => MechanismReport;
  stop: () => Promise<void>;
};

// How often the pointer is read while the database does not tell when it moves.
export const UNHEARD_POLL_MS = 60 * 1000;

const MOVE_ATTEMPTS = 5;

export const createGeneration = (pointer: Pointer, ctx: { onMoved: () => void | Promise<void> }): Generation => {
  // -1 until the first read, which sets a baseline and reports no move.
  let seen = -1;
  // The first look failed: what moved until one works is not known, so that one is followed like a move.
  let isBaselineLate = false;
  let checking = false;
  // Asked for while a look runs, which may have read the pointer before it moved: looked at again after it.
  let again = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const count = countMechanism(UNHEARD_POLL_MS);

  // Heard, nothing else would look again: a read or a move that failed is looked at again a minute later.
  const lookLater = (): void => {
    if (stopped || timer !== undefined || retry !== undefined) return;
    retry = setTimeout(() => {
      retry = undefined;
      void poll();
    }, UNHEARD_POLL_MS);
    retry.unref?.();
  };

  const polling = new Set<Promise<void>>();
  const tracked = (work: Promise<void>): Promise<void> => {
    polling.add(work);
    void work.finally(() => polling.delete(work));
    return work;
  };
  const poll = (): Promise<void> => tracked(pollNow());
  const pollNow = async (): Promise<void> => {
    if (checking) {
      again = true;
      return;
    }
    checking = true;
    try {
      const n = await readPointer();
      if (n === undefined || n === seen) return;
      if ((seen !== -1 || isBaselineLate) && !(await follow(n))) return;
      seen = n;
      isBaselineLate = false;
    } finally {
      checking = false;
      if (again && !stopped) {
        again = false;
        void poll();
      }
    }
  };

  let unread: { said: string; tries: number } | undefined;

  const readPointer = async (): Promise<number | undefined> => {
    let n: number;
    try {
      count.queried();
      n = await pointer.read();
    } catch (err) {
      const what = `could not read the generation pointer: ${err instanceof Error ? err.message : String(err)}`;
      if (unread?.said !== what) {
        console.error(`[moss:generation] ${what} — this process may be serving stale resolutions, and tries again at every look; this is said again only when it changes`, err);
      }
      unread = { said: what, tries: (unread?.tries ?? 0) + 1 };
      if (seen === -1) isBaselineLate = true;
      lookLater();
      return undefined;
    }
    if (unread !== undefined) {
      console.log(`[moss:generation] read the generation pointer again, after ${unread.tries} ${unread.tries === 1 ? 'look' : 'looks'} that failed`);
      unread = undefined;
    }
    return n;
  };

  let unfollowed: { said: string; tries: number } | undefined;

  const follow = async (n: number): Promise<boolean> => {
    try {
      await ctx.onMoved();
    } catch (err) {
      const where = seen === -1 ? `is at ${n} and may have moved while it could not be read,` : `moved (${seen} → ${n})`;
      const what = `the generation pointer ${where} and this process could not follow it: ${err instanceof Error ? err.message : String(err)}`;
      if (unfollowed?.said !== what) {
        console.error(`[moss:generation] ${what} — it is serving what it had, and tries again at every look; this is said again only when it changes`, err);
      }
      unfollowed = { said: what, tries: (unfollowed?.tries ?? 0) + 1 };
      lookLater();
      return false;
    }
    if (unfollowed !== undefined) {
      console.log(
        `[moss:generation] followed the generation pointer to ${n}, after ${unfollowed.tries} ${unfollowed.tries === 1 ? 'look' : 'looks'} that failed` +
          ' — this process serves what the rows say again',
      );
      unfollowed = undefined;
    }
    return true;
  };

  const move = async (): Promise<void> => {
    for (let attempt = 0; attempt < MOVE_ATTEMPTS; attempt += 1) {
      const n = await pointer.read();
      if (await pointer.move(n)) {
        // Our own move counts as seen, so the next poll does not reload for
        // it. Not when the counter was already ahead of `seen`: another
        // process's move is still unread here, and counting ours would skip it.
        if (seen === n || (seen === -1 && !isBaselineLate)) seen = n + 1;
        return;
      }
    }
    throw new Error(`the pointer moved under this process ${MOVE_ATTEMPTS} times in a row`);
  };

  void poll();

  return {
    bump: () => {
      void tracked(move().catch((err: unknown) => console.error('[moss:generation] could not move the pointer', err)));
    },
    current: () => seen,
    report: count.report,
    // Read when another process may have moved it. While that is not told, read once a minute; once it is again, read.
    told: {
      changed: () => {
        count.told();
        void poll();
      },
      hearing: (heard) => {
        if (timer !== undefined) clearInterval(timer);
        timer = undefined;
        if (stopped) return;
        count.hearing(heard);
        if (heard) {
          void poll();
          return;
        }
        timer = setInterval(() => {
          count.timerRun();
          void poll();
        }, UNHEARD_POLL_MS);
        timer.unref?.();
      },
    },
    stop: async () => {
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
      if (retry !== undefined) clearTimeout(retry);
      await Promise.all(polling);
    },
  };
};
