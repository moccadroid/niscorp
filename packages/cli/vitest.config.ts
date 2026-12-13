import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Most tests start the built command, and many of those start processes of their own.
    maxWorkers: Math.min(4, Math.max(1, availableParallelism() - 1)),
  },
});
