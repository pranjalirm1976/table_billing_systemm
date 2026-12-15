// The background worker: the hourly jobs on their own server.
import { startHourlyJobs } from './jobs/hourly.ts';

const url = process.env.WORKER_DATABASE_URL;
if (!url) throw new Error('WORKER_DATABASE_URL is not set');
const jobs = startHourlyJobs(url);
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    await jobs.stop();
    process.exit(0);
  });
}
