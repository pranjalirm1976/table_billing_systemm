import { defineConfig } from '@playwright/test';

// Needs "npm run infra:up", "npm run db:migrate" and a .env file.
export default defineConfig({
  testDir: 'e2e',
  timeout: 150_000,
  expect: { timeout: 10_000 },
  use: { actionTimeout: 15_000, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: [
    { command: 'node --env-file=.env apps/api/src/server.ts', url: 'http://127.0.0.1:4000/health' },
    { command: 'npm run dev:pos', url: 'http://localhost:5173' },
    { command: 'npm run dev:admin', url: 'http://localhost:5174' },
    { command: 'npm run dev:guest', url: 'http://localhost:5175' },
  ].map((server) => ({ ...server, reuseExistingServer: !process.env.CI })),
});
