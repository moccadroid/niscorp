import { clockOf } from '../schemas';
import type { ReflexState } from '../types';
import { materializedUnderOf } from './runtime';
import type { EngineDeps, LoadedReflex } from './runtime';
import { occurrencesBetween } from './occurrence';
import { openRun } from './match';

const MAX_OCCURRENCES_PER_TICK = 500;

export const stateOf = async (deps: EngineDeps, reflexId: string): Promise<ReflexState | undefined> =>
  (await deps.store.query({ table: 'state', where: { reflexId }, limit: 1 }))[0];

export const clockStates = async (deps: EngineDeps, reflexes: readonly LoadedReflex[]): Promise<Map<string, ReflexState>> => {
  const ids = reflexes.flatMap((loaded) => (clockOf(loaded.reflex.on) === undefined ? [] : [loaded.reflex.id]));
  if (ids.length === 0) return new Map();
  return new Map((await deps.store.query({ table: 'state', where: { reflexId: { in: ids } } })).map((state) => [state.reflexId, state]));
};

const patchState = async (deps: EngineDeps, reflexId: string, patch: Partial<ReflexState>): Promise<void> => {
  if (await deps.store.cas('state', reflexId, {}, patch)) return;
  const created = await deps.store.appendIfAbsent('state', { reflexId, armedAt: 0, ...patch });
  if (created === undefined) await deps.store.cas('state', reflexId, {}, patch);
};

export type MaterializeReport = { materialized: number; skippedOccurrences: number; runsCreated: number };

// The bookmark is written only when it moves for a reason: an occurrence was made or skipped, or what it
// is moved under changed. Empty time leaves it where it is, and the next pass finds the same nothing.
export const materializeClocks = async (deps: EngineDeps, now: number): Promise<MaterializeReport> => {
  const report: MaterializeReport = { materialized: 0, skippedOccurrences: 0, runsCreated: 0 };
  const reflexes = deps.reflexes();
  const states = await clockStates(deps, reflexes);

  for (const loaded of reflexes) {
    const clock = clockOf(loaded.reflex.on);
    if (clock === undefined) continue;

    const state = states.get(loaded.reflex.id);
    const under = materializedUnderOf(loaded.reflex);
    const recorded = state?.materializedThrough !== undefined && state.materializedUnder === under;
    const kept = state?.materializedThrough;
    // A bookmark moved under another clock, or while the reflex was on and it is off now (or the other way),
    // is not gone on from. One kept from before bookmarks said what they were moved under was moved on
    // every pass, and is gone on from once.
    const goesOn = state?.materializedUnder === undefined || recorded;
    const through = kept === undefined ? (loaded.armedAt > 0 ? loaded.armedAt : now) : goesOn ? kept : Math.max(kept, loaded.startsAt ?? now);
    if (!goesOn) loaded.startsAt ??= now;

    // A disabled reflex materializes nothing, and its bookmark is moved when it is turned off:
    // otherwise enabling it again would mint every occurrence of the pause.
    if (!loaded.reflex.enabled || now <= through) {
      if (!recorded) await patchState(deps, loaded.reflex.id, { materializedThrough: loaded.reflex.enabled ? through : Math.max(through, now), materializedUnder: under });
      continue;
    }

    const occurrences = occurrencesBetween(clock, through, now, MAX_OCCURRENCES_PER_TICK);
    const newest = occurrences.length === 0 ? undefined : occurrences[occurrences.length - 1];
    const { catchUp, lateMs } = loaded.reflex.policy;

    for (const occurrence of occurrences) {
      const isNewest = occurrence === newest;
      const late = now - occurrence.at > lateMs;
      const skip = catchUp === 'latest' ? !isNewest : catchUp === 'skip' ? late : false;

      const run = await openRun(deps, loaded, {
        cause: `occurrence:${occurrence.key}`,
        depth: 0,
        dueAt: occurrence.at,
        now,
        occurrence: occurrence.key,
        state: skip ? 'skipped' : 'pending',
        note: skip ? `catchUp: ${catchUp} — occurrence ${occurrence.key} was ${Math.round((now - occurrence.at) / 1000)}s late` : undefined,
      });

      if (skip) report.skippedOccurrences += 1;
      else if (run !== undefined) {
        report.materialized += 1;
        report.runsCreated += 1;
      }
    }

    if (newest === undefined && recorded) continue;
    // When the cap bites, the watermark stops at the last occurrence
    // materialized and the next advance resumes after it: `occurrencesBetween`
    // excludes its start.
    const capped = occurrences.length >= MAX_OCCURRENCES_PER_TICK && newest !== undefined;
    await patchState(deps, loaded.reflex.id, { materializedThrough: capped ? newest.at : now, materializedUnder: under });
  }

  return report;
};
