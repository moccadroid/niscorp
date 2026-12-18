import type { QueryEngine } from '@niscorp/vex';
import { countMechanism } from '../liveness';
import type { MechanismReport } from '../liveness';

// The tables the loader reads, its own reads' and those the app names: a change to one of them, this process's own
// writes included, forgets every resolved identity, and so does hearing the database again after a time it was not.
// Each is resolved again at its next look.
// It has no timer of its own: the age limit stays whether the database is heard or not. Its queries are counted where
// identities are resolved again.
export type IdentityTold = { read: (fingerprint: string) => void; forget: (all: () => void) => void; report: () => MechanismReport; stop: () => void };

// `tablesRead`: the tables a seeded read's answer comes from, by its fingerprint.
export type IdentityReads = { tablesRead: (fingerprint: string) => Promise<readonly string[]>; changes: Pick<QueryEngine['changes'], 'watch'> };

export const identityTold = (named: readonly string[], data: IdentityReads): IdentityTold => {
  const tables = new Set(named);
  const reads = new Set<string>();
  let forgetAll = (): void => {};
  let unwatch = (): void => {};
  let stopped = false;
  let heard: boolean | undefined;
  const count = countMechanism(0);
  const watch = (): void => {
    unwatch();
    unwatch =
      tables.size === 0 || stopped
        ? () => {}
        : data.changes.watch([...tables], {
            changed: () => {
              count.told();
              forgetAll();
            },
            // A watch begun for more tables while the database was heard missed nothing.
            hearing: (now) => {
              const was = heard;
              heard = now;
              count.hearing(now);
              if (now && was !== true) forgetAll();
            },
          });
  };
  return {
    read: (fingerprint: string): void => {
      if (reads.has(fingerprint)) return;
      reads.add(fingerprint);
      void data.tablesRead(fingerprint).then(
        (read) => {
          const before = tables.size;
          for (const table of read) tables.add(table);
          if (tables.size !== before) watch();
        },
        (error: unknown) => console.error('[moss:identity] could not find the tables an identity read reads; a change to them is not heard:', error),
      );
    },
    forget: (all: () => void): void => {
      forgetAll = all;
      watch();
    },
    report: count.report,
    stop: (): void => {
      stopped = true;
      unwatch();
    },
  };
};
