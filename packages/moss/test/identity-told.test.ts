import { describe, it, expect, vi } from 'vitest';
import { identityTold } from '../src/identity/told';

type Listener = { changed: (tables: readonly string[]) => void; hearing: (heard: boolean) => void };

const database = (readsOf: Record<string, readonly string[]>) => {
  const watches: { tables: readonly string[]; listener: Listener; ended: boolean }[] = [];
  return {
    watches,
    open: () => watches.filter((watch) => !watch.ended),
    data: {
      changes: {
        watch: (tables: readonly string[], listener: Listener) => {
          const watch = { tables, listener, ended: false };
          watches.push(watch);
          return () => {
            watch.ended = true;
          };
        },
      },
      tablesRead: async (fingerprint: string) => readsOf[fingerprint] ?? [],
    },
  };
};

describe('what the database tells of the tables the identity loader reads', () => {
  it('a read through the loader has its tables watched, and a change to one forgets every identity', async () => {
    const db = database({ 'people/roles': ['people', 'roles'] });
    const told = identityTold([], db.data);
    const forgot = vi.fn();
    told.forget(forgot);
    expect(db.open()).toEqual([]);
    told.read('people/roles');
    await vi.waitFor(() => expect(db.open().map((watch) => watch.tables)).toEqual([['people', 'roles']]));
    db.open()[0]?.listener.changed(['roles']);
    expect(forgot).toHaveBeenCalledTimes(1);
    told.stop();
  });

  it('a read of new tables while the database is heard watches them without forgetting the identities', async () => {
    const db = database({ 'grants/mine': ['grants'] });
    const told = identityTold(['staff'], db.data);
    const forgot = vi.fn();
    told.forget(forgot);
    db.open()[0]?.listener.hearing(true);
    told.read('grants/mine');
    await vi.waitFor(() => expect(db.open().map((watch) => watch.tables)).toEqual([['staff', 'grants']]));
    db.open()[0]?.listener.hearing(true);
    expect(forgot).toHaveBeenCalledTimes(1);
    told.stop();
  });

  it('the tables the app names are watched from the start, and a read of new tables watches them all', async () => {
    const db = database({ 'grants/mine': ['grants'] });
    const told = identityTold(['staff'], db.data);
    told.forget(() => {});
    expect(db.open().map((watch) => watch.tables)).toEqual([['staff']]);
    told.read('grants/mine');
    await vi.waitFor(() => expect(db.open().map((watch) => watch.tables)).toEqual([['staff', 'grants']]));
    told.read('grants/mine');
    expect(db.watches).toHaveLength(2);
    told.stop();
  });

  it('heard again, every identity is forgotten: what changed meanwhile is not known; not heard, nothing is', () => {
    const db = database({});
    const told = identityTold(['people'], db.data);
    const forgot = vi.fn();
    told.forget(forgot);
    db.open()[0]?.listener.hearing(false);
    expect(forgot).not.toHaveBeenCalled();
    db.open()[0]?.listener.hearing(true);
    expect(forgot).toHaveBeenCalledTimes(1);
    told.stop();
  });

  it('stopped, it watches nothing, and a read after watches nothing', async () => {
    const db = database({ 'people/roles': ['people'] });
    const told = identityTold(['staff'], db.data);
    told.forget(() => {});
    told.stop();
    told.read('people/roles');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(db.open()).toEqual([]);
  });
});
