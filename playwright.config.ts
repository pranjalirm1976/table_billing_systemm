import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { defineConfig } from '@playwright/test';

// Needs "npm run infra:up", "npm run db:migrate" and a .env file.
const env = parseEnv(readFileSync('.env', 'utf8'));
/** The built till, served the way production serves it, for the offline test. */
export const BUILT_POS = 'http://localhost:5176';

export default defineConfig({
  testDir: 'e2e',
  timeout: 150_000,
  expect: { timeout: 10_000 },
  use: { actionTimeout: 15_000, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: [
    {
      command: 'node --env-file=.env apps/api/src/server.ts',
      url: 'http://127.0.0.1:4000/health',
      // A variable set here wins over the file.
      env: { WEB_ORIGINS: `${env.WEB_ORIGINS},${BUILT_POS}` },
    },
    { command: 'npm run dev:pos', url: 'http://localhost:5173' },
    { command: 'npm run dev:admin', url: 'http://localhost:5174' },
    { command: 'npm run dev:guest', url: 'http://localhost:5175' },
    { command: 'npm run build -w apps/pos && npm run preview -w apps/pos', url: BUILT_POS, timeout: 180_000 },
  ].map((server) => ({ ...server, reuseExistingServer: !process.env.CI })),
});
