import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['apps/api/test/**/*.test.ts', 'packages/**/*.test.ts'],
    globalSetup: 'apps/api/test/global-setup.ts',
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
