import type { Change, ChangeSource } from '../adapters/postgres/changes.js';

export type ChangeFeedConfig = {
  /** How often the tables nothing tells are counted, and a lost link is tried again. */
  everyMs?: number;
  /** How long the link may stay silent before a change is sent round it to show it still carries them. 0: never. */
  probeMs?: number;
  /** How long a change sent round the link may take to come back. */
  answerMs?: number;
};

export type ChangeFeed = {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  hearing: () => boolean;
};

type Deps = {
  source: ChangeSource;
  /** The tables followed reads read, with the tables whose rows they share. */
  followed: () => readonly string[];
  /** Whether the database tells about this table. */
  tells: (table: string) => boolean;
  changed: (tables: readonly string[], transaction?: string) => void;
  /** `told`: the database said every table may have changed; otherwise a link was opened and what it missed is not known. */
  allChanged: (told?: boolean) => void;
  /** Whether the link is proven to carry every change: told once it is first known, then at each change of it. */
  heard?: (heard: boolean) => void;
  config?: ChangeFeedConfig;
  now?: () => number;
  warn?: (message: string) => void;
};

const DEFAULT_EVERY_MS = 60_000;
const DEFAULT_PROBE_MS = 10 * 60_000;
const DEFAULT_ANSWER_MS = 5_000;

const unref = (timer: ReturnType<typeof setTimeout>): void => {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') timer.unref();
};

// While the database is heard, it tells which tables each commit wrote. While it is not, and for a table it does not
// tell about, Postgres's write counts are read once per `everyMs`: a table whose count moved, or that is counted for
// the first time, has its followed reads read again.
export const createChangeFeed = ({ source, followed, tells, changed, allChanged, heard: onHeard = () => {}, config = {}, now = Date.now, warn = console.warn }: Deps): ChangeFeed => {
  const everyMs = config.everyMs ?? DEFAULT_EVERY_MS;
  const probeMs = config.probeMs ?? DEFAULT_PROBE_MS;
  const answerMs = config.answerMs ?? DEFAULT_ANSWER_MS;

  let unlisten: (() => Promise<void>) | undefined;
  let up = false;
  let stopped = false;
  let lastHeard = now();
  let warned = false;
  let ticking: Promise<void> | undefined;
  let starting: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const answers = new Map<string, (heard?: boolean) => void>();
  const counts = new Map<string, string>();
  let proved: boolean | undefined;

  const prove = (value: boolean): void => {
    if (stopped || proved === value) return;
    proved = value;
    onHeard(value);
  };

  const heard = (change: Change): void => {
    lastHeard = now();
    if ('probe' in change) {
      answers.get(change.probe)?.();
      return;
    }
    if (change.table === '*') allChanged(true);
    else changed([change.table], change.transaction);
  };

  const probe = async (): Promise<boolean> => {
    if (stopped) return false;
    const token = `${now()}-${Math.random().toString(36).slice(2)}`;
    const answered = new Promise<boolean>((resolve) => {
      answers.set(token, (heard = true) => resolve(heard));
      unref(setTimeout(() => resolve(false), answerMs));
    });
    const sent = await source.probe(token).then(
      () => true,
      () => false,
    );
    const ok = sent && (await answered);
    answers.delete(token);
    return ok;
  };

  const drop = async (): Promise<void> => {
    up = false;
    prove(false);
    const close = unlisten;
    unlisten = undefined;
    await close?.().catch(() => {});
  };

  const lost = (): void => {
    if (!up) return;
    void drop().then(() => tick());
  };

  const unheard = (): void => {
    if (warned) return;
    warned = true;
    warn(
      '[vex] the database is not telling this process what it writes (its pool cannot listen, or a pooler in transaction mode does not pass LISTEN on). ' +
        `Followed reads are counted instead: a change somebody else makes shows within ${Math.round(everyMs / 1000)} s.`,
    );
  };

  const open = async (): Promise<boolean> => {
    if (source.listen === undefined || stopped) return false;
    try {
      unlisten = await source.listen(heard, lost);
      up = true;
      lastHeard = now();
      return true;
    } catch {
      await drop();
      return false;
    }
  };

  // A pooler can take LISTEN and never pass a notification on: only one sent round shows the link carries them. A link
  // opened since, after this one was lost, is proven by whoever opened it.
  const proven = async (): Promise<boolean> => {
    const link = unlisten;
    if (await probe()) {
      warned = false;
      if (unlisten === link) prove(true);
      return true;
    }
    if (unlisten !== link) return true;
    await drop();
    return false;
  };

  const connect = async (): Promise<boolean> => {
    if ((await open()) && (await proven())) return true;
    unheard();
    prove(false);
    return false;
  };

  const count = async (): Promise<void> => {
    const tables = [...new Set(followed())].filter((table) => !up || !tells(table));
    for (const table of counts.keys()) if (!tables.includes(table)) counts.delete(table);
    if (tables.length === 0) return;
    const read = await source.counters(tables).catch(() => undefined);
    if (read === undefined || stopped) return;
    const moved = tables.filter((table) => counts.get(table) !== (read.get(table) ?? ''));
    for (const table of tables) counts.set(table, read.get(table) ?? '');
    if (moved.length > 0) changed(moved);
  };

  const beat = async (): Promise<void> => {
    if (!up) {
      if (await connect()) allChanged();
    } else if (probeMs > 0 && now() - lastHeard >= probeMs && !(await probe())) {
      await drop();
    }
    await count();
  };

  const tick = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    ticking ??= beat().finally(() => {
      ticking = undefined;
    });
    return ticking;
  };

  let proving: Promise<void> | undefined;

  return {
    // Settles once the database is listened to, before the first followed read is fetched, so nothing written after
    // that fetch goes unheard; rows read before are read again. The link is proven after; one that is not is counted
    // from the next tick.
    start: () => {
      starting ??= (async () => {
        const opened = await open();
        if (stopped) return;
        timer = setInterval(() => void tick(), everyMs);
        unref(timer);
        if (!opened) {
          unheard();
          prove(false);
          return;
        }
        allChanged();
        proving = proven().then((ok) => {
          if (ok) return;
          unheard();
          return tick();
        });
      })();
      return starting;
    },
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      for (const answer of answers.values()) answer(false);
      await starting;
      await proving;
      await ticking;
      await drop();
    },
    hearing: () => up,
  };
};
