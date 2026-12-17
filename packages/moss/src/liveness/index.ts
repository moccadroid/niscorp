export type MechanismReport = {
  /** Writes to its tables the database told of. */
  told: number;
  /** Times the database came to be heard, the first included: each time, everything it keeps was looked at once. */
  heard: number;
  /** Runs of its timer, which runs only while the database is not heard. */
  timerRuns: number;
  /** Runs its timer did not make because the database was heard: one for each interval of that time. */
  timerRunsSaved: number;
  /** Queries it sent. */
  queries: number;
};

export type MechanismCount = {
  told: () => void;
  hearing: (heard: boolean) => void;
  timerRun: () => void;
  queried: (count?: number) => void;
  report: () => MechanismReport;
};

export const countMechanism = (everyMs: number, now: () => number = Date.now): MechanismCount => {
  const counts = { told: 0, heard: 0, timerRuns: 0, queries: 0 };
  let heardSince: number | undefined;
  let heardMs = 0;
  return {
    told: () => void (counts.told += 1),
    hearing: (heard) => {
      if (heard && heardSince === undefined) {
        heardSince = now();
        counts.heard += 1;
      } else if (!heard && heardSince !== undefined) {
        heardMs += now() - heardSince;
        heardSince = undefined;
      }
    },
    timerRun: () => void (counts.timerRuns += 1),
    queried: (count = 1) => void (counts.queries += count),
    report: () => ({ ...counts, timerRunsSaved: everyMs > 0 ? Math.floor((heardMs + (heardSince === undefined ? 0 : now() - heardSince)) / everyMs) : 0 }),
  };
};
