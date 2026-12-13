import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/initialised-database.ts'],
    // The postgres suite starts a PGlite per case, slow on a machine busy with other work.
    testTimeout: 30_000,
  },
});
