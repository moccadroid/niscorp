import { PGlite, type PGliteOptions } from '@electric-sql/pglite';
import { afterEach, beforeEach, inject } from 'vitest';
import { initialisedDirectory } from './initialised-database';

// An open PGlite keeps some 230 MB. One made during a test is closed after it; one made for a whole
// file ends with that file's process.
const made: { duringTest?: PGlite[] } = {};

beforeEach(() => {
  made.duringTest = [];
});

afterEach(async () => {
  for (const database of made.duringTest ?? []) if (!database.closed) await database.close();
  delete made.duringTest;
});

export const pristineDatabases = (): ((options?: PGliteOptions) => PGlite) => {
  const cached: { directory?: Blob } = {};
  return (options = {}) => {
    cached.directory ??= initialisedDirectory(inject('initialisedDatabase'));
    const database = new PGlite({ ...options, loadDataDir: cached.directory });
    made.duringTest?.push(database);
    return database;
  };
};
