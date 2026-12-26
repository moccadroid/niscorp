export type Retry = {
  schedule: () => void;
  hurry: () => void;
  forget: () => void;
};

const CAP_MS = 30_000;
// A device that sleeps wakes its hidden pages again and again, and each would have a shell read its screens for nobody.
const AWAY_MS = 10 * 60_000;
// The host may not tell that the page is shown again, so a page that waits long looks for itself.
const LOOK_MS = 30_000;

const waitUpTo = (ms: number): number => ms / 2 + Math.random() * (ms / 2);

export const createRetry = (deps: { connect: () => void; nobodyWaits: () => boolean }): Retry => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let away = false;

  const connect = (): void => {
    away = false;
    deps.connect();
  };
  const soon = (): void => {
    const ceiling = Math.min(CAP_MS, 1000 * 2 ** attempts);
    attempts += 1;
    timer = setTimeout(connect, waitUpTo(ceiling));
  };
  const waitAway = (leftMs: number): void => {
    away = true;
    const from = Date.now();
    timer = setTimeout(
      () => {
        // A browser may run a hidden page's timers only once a minute, so what passed is counted; the clock also runs on
        // while the device sleeps, so never more than that minute.
        const passedMs = Math.min(Math.max(Date.now() - from, LOOK_MS), 2 * LOOK_MS);
        if (!deps.nobodyWaits() || passedMs >= leftMs) connect();
        else waitAway(leftMs - passedMs);
      },
      Math.min(LOOK_MS, leftMs),
    );
  };
  const schedule = (): void => {
    clearTimeout(timer);
    away = false;
    if (deps.nobodyWaits()) waitAway(waitUpTo(AWAY_MS));
    else soon();
  };

  return {
    schedule,
    hurry: () => {
      if (away) schedule();
    },
    forget: () => {
      clearTimeout(timer);
      away = false;
      attempts = 0;
    },
  };
};
