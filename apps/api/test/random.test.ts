// A few rounds of random.ts on every test run. "npm run test:random -- 1000" runs many more.
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ownerSql, startApp } from './helpers.ts';
import { randomRun } from './random.ts';

let server: Awaited<ReturnType<typeof startApp>>;
let db: pg.Pool;
beforeAll(async () => {
  server = await startApp();
  await server.app.listen({ port: 0, host: '127.0.0.1' });
  db = ownerSql();
});
afterAll(async () => {
  await db.end();
  await server.stop();
});

it('keeps every screen equal to the database while people act and connections drop', { timeout: 120_000 }, async () => {
  const seeds = [1, 2, 3, Date.now() % 100_000];
  for (const seed of seeds) {
    const { orders } = await randomRun(server, db, seed, 80);
    expect(orders, `seed ${seed}`).toBeGreaterThan(0);
  }
});
