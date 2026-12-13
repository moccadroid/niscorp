import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, inject } from 'vitest';
import { initialisedDirectory } from './initialised-database';

// An open PGlite keeps some 230 MB. One made during a test is closed after it; one made for a whole
// file ends with that file's process.
const made: { duringTest?: PGlite[] } = {};

beforeEach(() => {
  made.duringTest = [];
});

afterEach(async () => {
  for (const database of made.duringTest ?? []) {
    if (database.closed) continue;
    // A server that was just closed may have a read under way: this waits behind it.
    await database.query('SELECT 1');
    await database.close();
  }
  delete made.duringTest;
});

export const pristineDatabases = (): (() => PGlite) => {
  const cached: { directory?: Blob } = {};
  return () => {
    cached.directory ??= initialisedDirectory(inject('initialisedDatabase'));
    const database = new PGlite({ loadDataDir: cached.directory });
    made.duringTest?.push(database);
    return database;
  };
};
