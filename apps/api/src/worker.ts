// Background jobs, every hour: housekeeping, the summaries of the last 7 closed business days,
// and renewal reminders. Each is safe to run again, so nothing needs a queue yet.
import { sql } from 'kysely';
import { connect } from './db/index.ts';
import { logMailer, sendReminders } from './jobs/reminders.ts';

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

async function remind() {
  try {
    // 50 at a time, until none are left or 20 rounds have gone: the next hour takes the rest.
    const total = { queued: 0, sent: 0, failed: 0 };
    for (let round = 0; round < 20; round++) {
      const batch = await sendReminders(db, logMailer);
      total.queued += batch.queued;
      total.sent += batch.sent;
      total.failed += batch.failed;
      if (batch.sent + batch.failed === 0) break;
    }
    console.log(JSON.stringify({ job: 'reminders', ...total }));
  } catch (error) {
    console.error(JSON.stringify({ job: 'reminders', error: (error as Error).message }));
  }
}

const hourly = async () => {
  await maintain();
  await summarise();
  await remind();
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
