import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['apps/api/test/**/*.test.ts', 'apps/print-agent/test/**/*.test.ts', 'packages/**/*.test.ts'],
    globalSetup: 'apps/api/test/global-setup.ts',
    testTimeout: 20_000,
    // Each file opens its own pools. More files at once than this run out of database connections.
    maxWorkers: 6,
    hookTimeout: 30_000,
  },
});
