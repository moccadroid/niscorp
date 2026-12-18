import { TIDE_TABLES } from './store/postgres/tables';
import type { Tide } from './tide';
import type { AdvanceReport, Fact, Retention } from './types';

export type TideDriverReport = {
  /** Writes to tide's tables the database told of. */
  told: number;
  /** Times the database came to be heard, the first included: each time, what is due was asked once. */
  heard: number;
  /** Beats of the timer that runs only while the database is not heard. */
  timerRuns: number;
  /** Beats that timer did not make because the database was heard: one for each five minutes of that time. */
  timerRunsSaved: number;
  /** Questions of what is due next, each a few reads. */
  asked: number;
  /** Advances, each a pass over what is due. */
  advances: number;
};

export type TideDriver = {
  ingest: Tide['ingest'];
  fire: (reflexId: string, options: { now: number; input?: unknown; by?: string }) => Promise<Fact | undefined>;
  wake: () => Promise<void>;
  report: () => TideDriverReport;
  stop: () => Promise<void>;
};

/** What the database tells this process each commit wrote, whoever wrote it: moss's `server.changes`. */
export type TideChanges = {
  watch: (tables: readonly string[], listener: { changed: () => void; hearing: (heard: boolean) => void }) => () => void;
};

export type TideDriverConfig = {
  tide: Tide;
  now?: () => number;
  retention?: Retention;
  changes?: TideChanges;
};

// While the database does not tell this process what another wrote to tide's tables, what is due is asked this often.
const UNHEARD_BEAT_MS = 300_000;
// Work still due after a drain that moved nothing is tried again after this, doubling to the most.
const FIRST_RETRY_MS = 1_000;
const MOST_RETRY_MS = 300_000;
const SWEEP_EVERY_MS = 24 * 3_600_000;
const MAX_STEPS_PER_DRAIN = 10_000;

// Node does not refuse a delay over 2^31 - 1 ms (24.8 days): it warns and waits 1 ms, which
// would turn a far-off wake into a loop. Waking early costs one advance that finds nothing.
const LONGEST_TIMER_MS = 2 ** 31 - 1;
const waitable = (ms: number): number => Math.min(ms, LONGEST_TIMER_MS);

// Asked of the value and not of its type, so this file needs no runtime's types: Node's timers
// have `unref`, and a timer anywhere else is a number that holds nothing open.
const letProcessEnd = (timer: unknown): void => {
  if (typeof timer !== 'object' || timer === null || !('unref' in timer)) return;
  const unref: unknown = timer.unref;
  if (typeof unref === 'function') Reflect.apply(unref, timer, []);
};

const progressOf = (report: AdvanceReport): number =>
  report.materialized +
  report.skippedOccurrences +
  report.factsMatched +
  report.runsCreated +
  report.tasksCreated +
  report.executed +
  report.reclaimed +
  report.runsSettled +
  report.parked;

export const createTideDriver = (config: TideDriverConfig): TideDriver => {
  const { tide } = config;
  const now = config.now ?? (() => Date.now());
  // Work still due after a drain that moved nothing, a drain that failed, and a failed question of what is due put the
  // timer and told writes off until `nextTry`. A question that finds nothing due by now ends the wait.
  let retryMs = FIRST_RETRY_MS;
  let nextTry = 0;
  const backOff = (): void => {
    nextTry = now() + retryMs;
    retryMs = Math.min(retryMs * 2, MOST_RETRY_MS);
  };
  const counts = { told: 0, heard: 0, timerRuns: 0, asked: 0, advances: 0 };
  let heardSince: number | undefined;
  let heardMs = 0;

  let running = false;
  let queued = false;
  let stopped = false;
  let cycle: Promise<void> | undefined;
  let scheduling: Promise<void> | undefined;
  const beating = new Set<Promise<void>>();
  // Each question of what is due is numbered as it starts: one sets the timer only if none that started after it has.
  let questions = 0;
  let setBy = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // True when its first advance moved nothing.
  const drain = async (): Promise<boolean> => {
    for (let steps = 0; steps < MAX_STEPS_PER_DRAIN; steps += 1) {
      counts.advances += 1;
      const report = await tide.advance({ now: now(), clock: now });
      if (progressOf(report) === 0) return steps === 0;
      retryMs = FIRST_RETRY_MS;
      nextTry = 0;
    }
    console.error(`[tide:driver] a drain exceeded ${MAX_STEPS_PER_DRAIN} steps — stopping this pass; the next is due at once`);
    return false;
  };

  const arm = (due: number | undefined): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (due === undefined) return;
    timer = setTimeout(() => {
      if (now() < due) arm(due);
      else void wake();
    }, waitable(Math.max(due, nextTry) - now()));
    letProcessEnd(timer);
  };

  // `due` undefined is nothing due.
  type Answer = { order: number } & ({ failed: true } | { failed: false; due: number | undefined });
  const askNextDue = async (): Promise<Answer> => {
    questions += 1;
    const order = questions;
    try {
      counts.asked += 1;
      const due = await tide.nextDue(now());
      if (due === undefined || due > now()) {
        retryMs = FIRST_RETRY_MS;
        nextTry = 0;
      }
      return { order, failed: false, due };
    } catch (err) {
      if (!stopped) console.error('[tide:driver] next due', err);
      return { order, failed: true };
    }
  };

  const setFrom = (answer: Answer, stuck: boolean): void => {
    if (answer.order < setBy) return;
    setBy = answer.order;
    if (answer.failed || stuck) backOff();
    arm(answer.failed ? now() : answer.due);
  };

  // Never rejects: it runs detached, and an unhandled rejection would take the host's process down.
  const schedule = async (movedNothing: boolean): Promise<void> => {
    if (stopped) return;
    const answer = await askNextDue();
    if (stopped) return;
    setFrom(answer, !answer.failed && movedNothing && answer.due !== undefined && answer.due <= now());
  };

  const wake = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    queued = true;
    if (running) return cycle ?? Promise.resolve();
    running = true;
    cycle = (async () => {
      let movedNothing = false;
      while (queued) {
        queued = false;
        try {
          movedNothing = await drain();
        } catch (err) {
          console.error('[tide:driver]', err);
          movedNothing = false;
          backOff();
        }
      }
      running = false;
      cycle = undefined;
      scheduling = schedule(movedNothing);
    })();
    return cycle;
  };

  // A beat's question is one `nextDue`: a full advance only when something is due by now, else the timer is set for it.
  const beat = async (): Promise<void> => {
    const answer = await askNextDue();
    if (stopped) return;
    if (!answer.failed && answer.due !== undefined && answer.due <= now() && now() >= nextTry) await wake();
    else if (!running) setFrom(answer, false);
  };

  const track = (work: Promise<void>): void => {
    beating.add(work);
    void work.finally(() => beating.delete(work));
  };

  // A write to tide's tables, by this process or another, may have made something due: asked at once. A drain
  // running asks when it ends. Ten beats told while one asks are one more beat after it.
  let beatOut: Promise<void> | undefined;
  let beatAgain = false;
  const told = (): void => {
    if (stopped || running) return;
    if (beatOut !== undefined) {
      beatAgain = true;
      return;
    }
    beatOut = beat().finally(() => {
      beatOut = undefined;
      if (beatAgain) {
        beatAgain = false;
        told();
      }
    });
    track(beatOut);
  };

  // While the database is not heard, or nothing tells, a beat every five minutes; heard again, one beat.
  let unheard: ReturnType<typeof setInterval> | undefined;
  const hearing = (heard: boolean): void => {
    if (unheard !== undefined) clearInterval(unheard);
    unheard = undefined;
    if (stopped) return;
    if (heard) {
      if (heardSince === undefined) {
        heardSince = Date.now();
        counts.heard += 1;
      }
      told();
      return;
    }
    if (heardSince !== undefined) heardMs += Date.now() - heardSince;
    heardSince = undefined;
    unheard = setInterval(() => {
      counts.timerRuns += 1;
      told();
    }, UNHEARD_BEAT_MS);
    letProcessEnd(unheard);
  };
  const changed = (): void => {
    counts.told += 1;
    told();
  };
  const unwatch = config.changes?.watch(TIDE_TABLES, { changed, hearing }) ?? (hearing(false), () => {});

  const retention = config.retention;
  const sweeper =
    retention === undefined
      ? undefined
      : setInterval(() => {
          track(
            tide.sweep(now(), retention).then(
              () => {},
              (err: unknown) => console.error('[tide:driver] sweep', err),
            ),
          );
        }, SWEEP_EVERY_MS);
  if (sweeper !== undefined) letProcessEnd(sweeper);

  return {
    ingest: async (fact, options) => {
      const stored = await tide.ingest(fact, options);
      if (stored !== undefined) void wake();
      return stored;
    },
    fire: async (reflexId, options) => {
      const fact = await tide.fire(reflexId, options);
      void wake();
      return fact;
    },
    wake,
    report: () => ({ ...counts, timerRunsSaved: Math.floor((heardMs + (heardSince === undefined ? 0 : Date.now() - heardSince)) / UNHEARD_BEAT_MS) }),
    stop: async () => {
      stopped = true;
      unwatch();
      if (unheard !== undefined) clearInterval(unheard);
      if (sweeper !== undefined) clearInterval(sweeper);
      if (timer !== undefined) clearTimeout(timer);
      await Promise.all(beating);
      await cycle;
      await scheduling;
    },
  };
};
