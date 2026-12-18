import { clockOf } from '../schemas';
import { occurrencesBetween } from './occurrence';
import { clockStates } from './materialize';
import { materializedUnderOf } from './runtime';
import type { EngineDeps } from './runtime';

const CLOCK_HORIZON_MS = 370 * 24 * 60 * 60 * 1000;

export const nextDue = async (deps: EngineDeps, now: number): Promise<number | undefined> => {
  let due: number | undefined;
  const consider = (at: number | undefined): void => {
    if (at === undefined) return;
    if (due === undefined || at < due) due = at;
  };

  const [immediate] = await deps.store.query({
    table: 'fact',
    where: { deliveredAt: { isNull: true }, parked: { isNull: true }, notBefore: { isNull: true } },
    order: [{ by: 'at' }],
    limit: 1,
  });
  consider(immediate?.at);
  const [delayed] = await deps.store.query({
    table: 'fact',
    where: { deliveredAt: { isNull: true }, parked: { isNull: true }, notBefore: { isNull: false } },
    order: [{ by: 'notBefore' }],
    limit: 1,
  });
  consider(delayed?.notBefore);

  // Pending runs only: a fanned run waiting on a retrying task would report a
  // past instant on every call. Its tasks, below, are what is due.
  const [run] = await deps.store.query({ table: 'run', where: { state: 'pending' }, order: [{ by: 'dueAt' }], limit: 1 });
  consider(run?.dueAt);
  // A settled run whose fact was not admitted yet: the advance that settled it stopped before it.
  const [settled] = await deps.store.query({ table: 'run', where: { state: 'settled', drained: { ne: true } }, limit: 1 });
  if (settled !== undefined) consider(now);

  // Only the tasks a claim would take: a task of a reflex that is not loaded waits for a load, not a time.
  const loaded = { in: deps.reflexes().map((entry) => entry.reflex.id) };
  const [waiting] = await deps.store.query({
    table: 'task',
    where: { reflexId: loaded, state: { in: ['pending', 'retrying'] } },
    order: [{ by: 'notBefore' }],
    limit: 1,
  });
  consider(waiting?.notBefore);
  const [claimed] = await deps.store.query({ table: 'task', where: { reflexId: loaded, state: 'claimed' }, order: [{ by: 'claimedUntil' }], limit: 1 });
  consider(claimed?.claimedUntil);

  const reflexes = deps.reflexes();
  const states = await clockStates(deps, reflexes);
  for (const loaded of reflexes) {
    const clock = clockOf(loaded.reflex.on);
    if (clock === undefined) continue;
    const state = states.get(loaded.reflex.id);
    if (state?.materializedThrough === undefined) {
      consider(now);
      continue;
    }
    // A bookmark moved under another clock or on/off is due now until this clock has a start, or while it is off, and
    // then at its next occurrence since that start: two processes running two definitions of one clock would otherwise move it back
    // and forth, each woken by the other's write. One that says nothing of what it was moved under (kept before it
    // could, or by a store that keeps no such field) is gone on from, and is due at the next occurrence while off
    // too: only an advance then moves it past the pause.
    if (state.materializedUnder !== undefined && state.materializedUnder !== materializedUnderOf(loaded.reflex)) {
      const from = loaded.startsAt === undefined ? undefined : Math.max(state.materializedThrough, loaded.startsAt);
      if (from === undefined || !loaded.reflex.enabled) consider(now);
      else consider(occurrencesBetween(clock, from, from + CLOCK_HORIZON_MS, 1)[0]?.at);
      continue;
    }
    if (loaded.reflex.enabled || state.materializedUnder === undefined) consider(occurrencesBetween(clock, state.materializedThrough, state.materializedThrough + CLOCK_HORIZON_MS, 1)[0]?.at);
  }

  return due;
};
