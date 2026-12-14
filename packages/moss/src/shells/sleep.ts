import type { Live } from './host-state';

const ASLEEP_AFTER_MS = 60 * 1000;

const pauseAll = (live: Live): void => {
  for (const read of live.reads) read.pause();
};

// A shell nobody is connected to stops asking: its live reads are paused, and
// what is on its screens is of the moment it fell asleep. Nobody is shown it,
// and nothing is told to it, before `wake` is done.
export const sleepIfLeft = (live: Live, now: number): void => {
  if (live.connections.size > 0 || live.waking !== undefined || now - live.awakeSince < ASLEEP_AFTER_MS) return;
  live.asleep = true;
  // Also where it slept already: code of the app's that still runs can have opened a screen meanwhile.
  pauseAll(live);
};

const within = (limitMs: number, work: Promise<unknown>): Promise<unknown> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`moss: the live reads of a shell were not answered within ${String(limitMs)}ms.`)), limitMs);
    timer.unref?.();
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

// Rejects where one read was not answered: the shell sleeps on, as it was.
export const wake = (live: Live, limitMs: number): Promise<void> => {
  if (!live.asleep) return Promise.resolve();
  live.waking ??= within(limitMs, Promise.all([...live.reads].map((read) => read.resume())))
    .then(() => {
      live.asleep = false;
      live.awakeSince = Date.now();
    })
    .catch((error: unknown) => {
      // Also what is still being asked: an answer that never comes would otherwise pass for one at the next wake.
      pauseAll(live);
      throw error;
    })
    .finally(() => {
      delete live.waking;
    });
  return live.waking;
};
