// Background jobs. Phase 1 needs only hourly housekeeping; pg-boss arrives with the first
// queued work (menu images, Phase 2).
import { sql } from 'kysely';
import { connect } from './db/index.ts';

const url = process.env.WORKER_DATABASE_URL;
if (!url) throw new Error('WORKER_DATABASE_URL is not set');
const db = connect(url, 2);

async function maintain() {
  try {
    const { rows } = await sql<{ result: object }>`select app.run_maintenance() as result`.execute(db);
    console.log(JSON.stringify({ job: 'maintenance', ...rows[0]?.result }));
  } catch (error) {
    console.error(JSON.stringify({ job: 'maintenance', error: (error as Error).message }));
  }
}

await maintain();
const timer = setInterval(maintain, 3_600_000);
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    clearInterval(timer);
    await db.destroy();
    process.exit(0);
  });
}
