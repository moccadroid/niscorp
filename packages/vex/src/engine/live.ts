import type { Row } from '../adapters/adapter.types.js';
import { hashText } from '../utils/canonical.js';
import type { Place } from './affects.js';
import type { ChangeFeedConfig } from './changes.js';

// Stored rows are a cache: evicting one costs a query and breaks nothing. A
// follow is not one, and ends only when its last follower's signal aborts, so
// the two are kept apart. Rows carry the table versions from before their
// fetch began, so a read that straddles a write lands already stale.

export type LiveRowsConfig = {
  ttlMs?: number;
  /** How the database's word of what it wrote is kept heard (Postgres). */
  changes?: ChangeFeedConfig;
  maxEntries?: number;
  /** Measured as the length of each result's JSON. */
  maxBytes?: number;
  maxEntryBytes?: number;
  debounceMs?: number;
};

export type LiveRowsStats = {
  entries: number;
  bytes: number;
  follows: number;
  followers: number;
  hits: number;
  misses: number;
  evictions: number;
  oversized: number;
  /** Followed reads read again: after a write, or at a re-check whose key moved. */
  refreshes: number;
  /** Re-checks of a followed read answered from its kept rows, with no read. */
  recheckedUnread: number;
  /** Followed reads a write was weighed against, could not have changed, and were not read again. */
  ruledOut: number;
};

export type LiveRowsEvent =
  | { type: 'rows.evict'; reason: 'capacity' | 'oversized'; bytes: number }
  | { type: 'rows.error'; message: string; code?: string; fingerprint?: string };

export type RowsSource = {
  tables: readonly string[];
  places?: readonly Place[];
  fetch: () => Promise<Row[]>;
  /** When rows it fetched stop being what it would fetch, with no write: they are fetched again then. */
  until?: (rows: Row[]) => number | undefined;
};

// What a follower reads: rows under one key, and what is done with them.
export type RowsReading = {
  key: string;
  source: RowsSource;
  deliver: (rows: Row[]) => void;
};

export type RowsFollower = {
  fingerprint?: string;
  deliver: (rows: Row[]) => void;
  /** Asked once per TTL for what this follower reads now. Left out, it reads what it read first. */
  again?: () => Promise<RowsReading>;
};

export type LiveRows = {
  read: (key: string, source: RowsSource) => Promise<Row[]>;
  follow: (key: string, source: RowsSource, rows: Row[], follower: RowsFollower, signal: AbortSignal) => void;
  /** `concerned` says which of the followed reads of these tables are asked again. Left out, all of them. */
  invalidate: (tables: readonly string[], concerned?: (places: readonly Place[] | undefined) => boolean) => void;
  /** The tables some followed read reads. */
  followed: () => string[];
  /** The tables some stored, followed or fetching read reads. */
  tables: () => string[];
  stats: () => LiveRowsStats;
  /** Settles once no fetch of this store is out. */
  stop: () => Promise<void>;
};

const DEFAULT_TTL_MS = 60_000;
const DEFAULT_MAX_ENTRIES = 5_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_DEBOUNCE_MS = 10;
const THRASH_WINDOW_MS = 60_000;
const THRASH_FLOOR = 100;
const MOST_DELAY_MS = 2_147_483_647;
const ASKED_AT_ONCE = 100;
const ASKED_NEXT = 20;
const ASKED_EVERY_MS = 25;

// `order` is when the fetch began, counted in fetches.
type Fetched = { rows: Row[]; bytes: number; hash: string; tables: readonly string[]; seen: readonly number[]; order: number; at: number; until: number | undefined };
type Flight = { promise: Promise<Fetched>; tables: readonly string[]; seen: readonly number[] };
type Recheck = { since: number; refetched: Map<string, Promise<Fetched | undefined>> };
type Following = {
  key: string;
  fingerprint: string | undefined;
  again: () => Promise<RowsReading> | RowsReading;
  recheck: (asked: Recheck) => void;
  // Absent while what this follower may read is not known: it gets nothing.
  deliver: ((rows: Row[]) => void) | undefined;
  // The hash of the rows delivered last, and the order of their fetch.
  told: string | undefined;
  landed: number;
  asks: number;
  answered: number;
};
// `latest`: the newest rows of this key handed to its followers.
type Follow = { source: RowsSource; followers: Set<Following>; latest?: Fetched; timer?: ReturnType<typeof setInterval>; ends?: ReturnType<typeof setTimeout> };

const unref = (timer: ReturnType<typeof setTimeout>): void => {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') timer.unref();
};

export const createLiveRows = (
  config: LiveRowsConfig = {},
  emit: (event: LiveRowsEvent) => void = () => {},
  now: () => number = Date.now,
  writesTold = true,
): LiveRows => {
  const ttlMs = config.ttlMs ?? DEFAULT_TTL_MS;
  const maxEntries = config.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxBytes = config.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxEntryBytes = config.maxEntryBytes ?? Math.floor(maxBytes / 10);
  const debounceMs = config.debounceMs ?? DEFAULT_DEBOUNCE_MS;

  const versions = new Map<string, number>();
  const versionOf = (table: string): number => versions.get(table) ?? 0;
  const snapshot = (tables: readonly string[]): number[] => tables.map(versionOf);
  const unchanged = (tables: readonly string[], seen: readonly number[]): boolean =>
    tables.every((table, i) => versionOf(table) === seen[i]);
  const current = (fetched: Fetched): boolean => unchanged(fetched.tables, fetched.seen) && (fetched.until === undefined || now() < fetched.until);

  // Insertion order is recency: a hit is re-inserted, the oldest is first out.
  const stored = new Map<string, Fetched>();
  let bytes = 0;
  let fetches = 0;
  const flights = new Map<string, Flight>();
  const out = new Set<Promise<Fetched>>();
  const fetchedOf = new WeakMap<Row[], Fetched>();
  const follows = new Map<string, Follow>();
  const followsByTable = new Map<string, Set<string>>();

  const counts = { hits: 0, misses: 0, evictions: 0, oversized: 0, refreshes: 0, recheckedUnread: 0, ruledOut: 0 };
  const thrash = { start: now(), hits: 0, evictions: 0, warned: 0 };

  const drop = (key: string): void => {
    const entry = stored.get(key);
    if (entry === undefined) return;
    stored.delete(key);
    bytes -= entry.bytes;
  };

  const noteEviction = (): void => {
    const at = now();
    if (at - thrash.start > THRASH_WINDOW_MS) {
      thrash.start = at;
      thrash.hits = 0;
      thrash.evictions = 0;
    }
    thrash.evictions += 1;
    if (thrash.evictions >= THRASH_FLOOR && thrash.evictions > thrash.hits && at - thrash.warned > THRASH_WINDOW_MS) {
      thrash.warned = at;
      console.warn(
        `[vex:rows] evicting faster than answering (${thrash.evictions} evictions, ${thrash.hits} hits this minute) — raise the engine's rows.maxBytes / rows.maxEntries.`,
      );
    }
  };

  const store = (key: string, fetched: Fetched): void => {
    drop(key);
    if (fetched.bytes > maxEntryBytes) {
      counts.oversized += 1;
      emit({ type: 'rows.evict', reason: 'oversized', bytes: fetched.bytes });
      return;
    }
    stored.set(key, fetched);
    bytes += fetched.bytes;
    while (stored.size > maxEntries || bytes > maxBytes) {
      const oldest = stored.keys().next();
      if (oldest.done === true) break;
      const evicted = stored.get(oldest.value);
      drop(oldest.value);
      counts.evictions += 1;
      emit({ type: 'rows.evict', reason: 'capacity', bytes: evicted?.bytes ?? 0 });
      noteEviction();
    }
  };

  // Not the rows stored by the first `since` fetches.
  const fetchRows = (key: string, source: RowsSource, since: number): Promise<Fetched> => {
    const hit = stored.get(key);
    if (hit !== undefined) {
      if (hit.order > since && now() - hit.at < ttlMs && current(hit)) {
        stored.delete(key);
        stored.set(key, hit);
        counts.hits += 1;
        thrash.hits += 1;
        return Promise.resolve(hit);
      }
      drop(key);
    }
    counts.misses += 1;
    // Join a fetch already out, but only one that started after the last write
    // to these tables: an older one is about to return stale rows.
    const flight = flights.get(key);
    if (flight !== undefined && unchanged(flight.tables, flight.seen)) return flight.promise;

    fetches += 1;
    const order = fetches;
    const { tables } = source;
    const seen = snapshot(tables);
    const promise = source.fetch().then((rows) => {
      const text = JSON.stringify(rows) ?? '';
      const fetched: Fetched = { rows, bytes: text.length, hash: hashText(text), tables, seen, order, at: now(), until: source.until?.(rows) };
      fetchedOf.set(rows, fetched);
      store(key, fetched);
      return fetched;
    });
    const entry: Flight = { promise, tables, seen };
    flights.set(key, entry);
    out.add(promise);
    const settle = (): void => {
      if (flights.get(key) === entry) flights.delete(key);
      out.delete(promise);
    };
    promise.then(settle, settle);
    return promise;
  };

  const read = async (key: string, source: RowsSource): Promise<Row[]> => (await fetchRows(key, source, 0)).rows;

  const report = (err: unknown, fingerprint: string | undefined): void =>
    emit({
      type: 'rows.error',
      message: err instanceof Error ? err.message : String(err),
      ...(err instanceof Error && 'code' in err && typeof err.code === 'string' ? { code: err.code } : {}),
      ...(fingerprint === undefined ? {} : { fingerprint }),
    });

  const refetch = async (key: string, source: RowsSource, since: number): Promise<Fetched | undefined> => {
    try {
      const fetched = await fetchRows(key, source, since);
      counts.refreshes += 1;
      return fetched;
    } catch (err) {
      const waiting = [...(follows.get(key)?.followers ?? [])];
      for (const fingerprint of new Set(waiting.map((follower) => follower.fingerprint))) report(err, fingerprint);
      return undefined;
    }
  };

  const hand = (follower: Following, fetched: Fetched): void => {
    if (follower.deliver === undefined || fetched.order < follower.landed) return;
    follower.landed = fetched.order;
    if (fetched.hash === follower.told) return;
    follower.told = undefined;
    try {
      follower.deliver(fetched.rows);
      follower.told = fetched.hash;
    } catch (err) {
      report(err, follower.fingerprint);
    }
  };

  const dirty = new Set<string>();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  const schedule = (key: string): void => {
    dirty.add(key);
    if (flushTimer !== undefined) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      const keys = [...dirty];
      dirty.clear();
      for (const next of keys) void refresh(next);
    }, debounceMs);
    unref(flushTimer);
  };

  const refresh = async (key: string): Promise<void> => {
    const follow = follows.get(key);
    if (follow === undefined) return;
    const fetched = await refetch(key, follow.source, 0);
    if (fetched === undefined) return;
    keepLatest(key, fetched);
    for (const follower of follow.followers) hand(follower, fetched);
  };

  const keepLatest = (key: string, fetched: Fetched): void => {
    const follow = follows.get(key);
    if (follow === undefined || (follow.latest !== undefined && fetched.order <= follow.latest.order)) return;
    follow.latest = fetched;
    endAt(key, follow);
  };

  // A deadline already passed when the rows land is fetched again at once.
  const endAt = (key: string, follow: Follow): void => {
    clearTimeout(follow.ends);
    follow.ends = undefined;
    const until = follow.latest?.until;
    if (until === undefined || follows.get(key) !== follow) return;
    const delay = until - now();
    if (delay <= 0) {
      schedule(key);
      return;
    }
    follow.ends = setTimeout(() => (now() < until ? endAt(key, follow) : schedule(key)), Math.min(delay, MOST_DELAY_MS));
    unref(follow.ends);
  };

  // Rows nothing has written over since they were read are what a re-check would read again. Where nothing says what
  // was written, a re-check reads them again.
  const unwrittenRows = (key: string): Fetched | undefined => {
    if (!writesTold) return undefined;
    const latest = follows.get(key)?.latest;
    return latest !== undefined && current(latest) ? latest : undefined;
  };

  const join = (follower: Following, source: RowsSource): void => {
    const { key } = follower;
    const existing = follows.get(key);
    if (existing !== undefined) {
      existing.followers.add(follower);
      return;
    }
    const follow: Follow = { source, followers: new Set([follower]) };
    follows.set(key, follow);
    for (const table of source.tables) {
      const keys = followsByTable.get(table) ?? new Set();
      followsByTable.set(table, keys.add(key));
    }
    if (!Number.isFinite(ttlMs)) return;
    follow.timer = setInterval(() => recheck(follow), ttlMs);
    unref(follow.timer);
  };

  const leave = (follower: Following): void => {
    const { key } = follower;
    const follow = follows.get(key);
    if (follow === undefined) return;
    follow.followers.delete(follower);
    if (follow.followers.size > 0) return;
    follows.delete(key);
    dirty.delete(key);
    clearInterval(follow.timer);
    clearTimeout(follow.ends);
    for (const table of follow.source.tables) {
      const keys = followsByTable.get(table);
      keys?.delete(key);
      if (keys !== undefined && keys.size === 0) followsByTable.delete(table);
    }
  };

  // One queue for the followers of every read, worked off a part at a time within half a TTL. Reads that many follow come
  // due together, and all of their followers asked in one go stop whatever else the process does.
  const due: { follow: Follow; follower: Following; asked: Recheck }[] = [];
  let pace = 0;
  const askDue = (most: number): void => {
    for (const { follow, follower, asked } of due.splice(0, most)) if (follow.followers.has(follower)) follower.recheck(asked);
    if (due.length === 0) {
      pace = 0;
      return;
    }
    unref(setTimeout(() => askDue(pace), ASKED_EVERY_MS));
  };
  // Once per TTL: who is following may read something else by now (a day
  // passed, a role was lost). The rows are read again only where that moved
  // the follower to another key, or a write moved their tables.
  const recheck = (follow: Follow): void => {
    const asked: Recheck = { since: fetches, refetched: new Map() };
    for (const follower of follow.followers) due.push({ follow, follower, asked });
    const isAsking = pace > 0;
    pace = Math.max(pace, ASKED_NEXT, Math.ceil((due.length * ASKED_EVERY_MS * 2) / ttlMs));
    if (!isAsking) askDue(Math.max(pace, ASKED_AT_ONCE));
  };

  // The timer of a key runs in the async context of whoever followed it first.
  // This waits in the follower's own, and a host that reads there who is
  // calling is answered about the right one.
  const waitForRechecks = async (follower: Following): Promise<void> => {
    for (;;) {
      const asked = await new Promise<Recheck>((resolve) => {
        follower.recheck = resolve;
      });
      void askAgain(follower, asked);
    }
  };

  const askAgain = async (follower: Following, { since, refetched }: Recheck): Promise<void> => {
    follower.asks += 1;
    const ask = follower.asks;
    let reading: RowsReading;
    try {
      reading = await follower.again();
    } catch (err) {
      if (ask < follower.answered) return;
      follower.answered = ask;
      follower.deliver = undefined;
      report(err, follower.fingerprint);
      return;
    }
    if (ask < follower.answered) return;
    follower.answered = ask;

    const { key, source, deliver } = reading;
    if (key !== follower.key) {
      leave(follower);
      follower.key = key;
      follower.landed = 0;
      join(follower, source);
    }
    if (deliver !== follower.deliver) {
      follower.deliver = deliver;
      follower.told = undefined;
    }
    const kept = unwrittenRows(key);
    if (kept !== undefined && !refetched.has(key)) counts.recheckedUnread += 1;
    const rows = refetched.get(key) ?? (kept !== undefined ? Promise.resolve(kept) : refetch(key, source, since));
    refetched.set(key, rows);
    const first = await rows;
    // A round takes a while: what it read at its start, or failed to, can have been read again since.
    const latest = follows.get(key)?.latest;
    const isNewer = latest !== undefined && (first === undefined ? current(latest) : latest.order > first.order);
    const fetched = isNewer ? latest : first;
    if (fetched === undefined || follower.deliver === undefined || follower.key !== key) return;
    keepLatest(key, fetched);
    hand(follower, fetched);
    if (!unchanged(fetched.tables, fetched.seen)) schedule(key);
  };

  const end = (follower: Following): void => {
    follower.answered = Infinity;
    follower.deliver = undefined;
    leave(follower);
  };

  let stopped = false;

  const follow = (key: string, source: RowsSource, rows: Row[], { fingerprint, deliver, again }: RowsFollower, signal: AbortSignal): void => {
    if (signal.aborted || stopped) return;
    const fetched = fetchedOf.get(rows);
    const follower: Following = {
      key,
      fingerprint,
      again: again ?? (() => ({ key, source, deliver })),
      recheck: () => {},
      deliver,
      told: fetched?.hash,
      landed: fetched?.order ?? 0,
      asks: 0,
      answered: 0,
    };
    join(follower, source);
    if (fetched !== undefined) keepLatest(key, fetched);
    void waitForRechecks(follower);
    // A write that landed while these rows were read told nobody who was not following yet.
    if (fetched === undefined || !unchanged(fetched.tables, fetched.seen)) schedule(key);
    signal.addEventListener('abort', () => end(follower), { once: true });
  };

  // Rows a write cannot have changed stay what a re-check would read: they are stamped with the versions after it.
  const invalidate: LiveRows['invalidate'] = (tables, concerned = () => true) => {
    const keys = [...new Set(tables.flatMap((table) => [...(followsByTable.get(table) ?? [])]))];
    const asked = new Set(keys.filter((key) => concerned(follows.get(key)?.source.places)));
    const untouched = keys.filter((key) => !asked.has(key) && unwrittenRows(key) !== undefined);
    for (const table of tables) versions.set(table, versionOf(table) + 1);
    counts.ruledOut += untouched.length;
    for (const key of asked) schedule(key);
    for (const key of untouched) {
      const follow = follows.get(key);
      if (follow?.latest !== undefined) follow.latest = { ...follow.latest, seen: snapshot(follow.latest.tables) };
    }
  };

  const stats = (): LiveRowsStats => {
    let followers = 0;
    for (const entry of follows.values()) followers += entry.followers.size;
    return { entries: stored.size, bytes, follows: follows.size, followers, ...counts };
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    if (flushTimer !== undefined) clearTimeout(flushTimer);
    flushTimer = undefined;
    for (const { followers } of follows.values()) for (const follower of followers) end(follower);
    await Promise.allSettled([...out]);
  };

  const tables = (): string[] =>
    [...new Set([...stored.values(), ...flights.values(), ...follows.values()].flatMap((entry) => ('source' in entry ? entry.source.tables : entry.tables)))];

  return { read, follow, invalidate, followed: () => [...followsByTable.keys()], tables, stats, stop };
};
