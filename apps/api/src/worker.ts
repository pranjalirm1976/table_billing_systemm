// Background jobs, every hour: housekeeping, and the summaries of the last 7 closed business
// days. Both are safe to run again, so nothing needs a queue yet.
import { sql } from 'kysely';
import { connect } from './db/index.ts';

const url = process.env.WORKER_DATABASE_URL;
if (!url) throw new Error('WORKER_DATABASE_URL is not set');
const db = connect(url, 2);

async function maintain() {
  try {
    const { rows } = await sql<{ result: object }>`select app.run_maintenance()
      || jsonb_build_object('guests_deleted', app.delete_old_guests()) as result`.execute(db);
    console.log(JSON.stringify({ job: 'maintenance', ...rows[0]?.result }));
  } catch (error) {
    console.error(JSON.stringify({ job: 'maintenance', error: (error as Error).message }));
  }
}

async function summarise() {
  try {
    const { rows } = await sql<{ days: number }>`select app.build_summaries(7) as days`.execute(db);
    console.log(JSON.stringify({ job: 'summaries', branch_days: rows[0]?.days }));
  } catch (error) {
    console.error(JSON.stringify({ job: 'summaries', error: (error as Error).message }));
  }
}

const hourly = async () => {
  await maintain();
  await summarise();
};
await hourly();
const timer = setInterval(hourly, 3_600_000);
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    clearInterval(timer);
    await db.destroy();
    process.exit(0);
  });
}
