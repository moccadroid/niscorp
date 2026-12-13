import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    include: ['test/**/*.test.ts'],
    // Each process runs whole Postgres databases: one per core takes more memory than a machine has.
    maxWorkers: Math.min(4, Math.max(1, availableParallelism() - 1)),
    globalSetup: ['test/initialised-database.ts'],
    // A beforeAll that boots PGlite, a WASM Postgres, takes more than the
    // default 10s on a two-core CI runner under worker contention.
    hookTimeout: 30_000,
    testTimeout: 30_000,
  },
});
