// npm run test:random -- 1000 [parallel]: runs seeds 1 to 1000 (SEED=n starts elsewhere).
// npm run test:random -- 118,131: runs exactly these seeds again.
// Uses the test database, never the development one.
import setup from './global-setup.ts';
import { ownerSql, startApp } from './helpers.ts';
import { randomRun } from './random.ts';

const given = process.argv[2] ?? '100';
const first = Number(process.env.SEED ?? 1);
const seeds = given.includes(',')
  ? given.split(',').map(Number)
  : Array.from({ length: Number(given) }, (_, i) => first + i);
const runs = seeds.length;
const parallel = Number(process.argv[3] ?? 4);

await setup();
const server = await startApp();
await server.app.listen({ port: 0, host: '127.0.0.1' });
const db = ownerSql();
const started = Date.now();
let next = 0;
let passed = 0;
let orders = 0;
const failures: string[] = [];
const actions: Record<string, number> = {};

async function worker() {
  while (next < runs) {
    const seed = seeds[next++] ?? 0;
    try {
      const result = await randomRun(server, db, seed, 80);
      passed++;
      orders += result.orders;
      for (const [name, n] of Object.entries(result.actions)) actions[name] = (actions[name] ?? 0) + n;
    } catch (error) {
      failures.push(`${seed}: ${(error as Error).message}`);
      console.error(`Seed ${seed} failed:`, (error as Error).message);
    }
    const done = passed + failures.length;
    if (done % 25 === 0)
      console.log(`${done}/${runs} runs, ${failures.length} failed, ${Math.round((Date.now() - started) / 1000)} s`);
  }
}
await Promise.all(Array.from({ length: parallel }, worker));
console.log(`\n${passed} of ${runs} runs passed, ${orders} orders, in ${Math.round((Date.now() - started) / 1000)} s`);
console.log('Actions:', JSON.stringify(actions));
if (failures.length) console.log(`Failed seeds:\n${failures.join('\n')}`);
await db.end();
await server.stop();
process.exit(failures.length ? 1 : 0);
