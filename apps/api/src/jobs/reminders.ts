// Renewal reminders at 7, 3 and 1 days before a plan ends. The database decides who gets
// which (app.queue_reminders, once each); this hands them to the mail service.
import { sql } from 'kysely';
import type { Database } from '../db/index.ts';

export type Mail = { to: string; subject: string; body: string };
export type Mailer = (mail: Mail) => Promise<void>;

/**
 * No mail provider is chosen yet (docs/architecture/07). Until one is, mail is written to the
 * log and the owner also sees each reminder in the app, under Settings.
 */
export const logMailer: Mailer = async (mail) => {
  // The address stays out of the log.
  console.log(JSON.stringify({ job: 'mail', subject: mail.subject }));
};

export async function sendReminders(db: Database, mailer: Mailer, now = new Date()) {
  const { rows: queued } = await sql<{ n: number }>`select app.queue_reminders(${now}::timestamptz) as n`.execute(db);
  const { rows } = await sql<{ id: string; to_email: string; subject: string; body: string }>`
    select * from app.reminders_to_send(50)`.execute(db);
  let sent = 0;
  for (const row of rows) {
    try {
      await mailer({ to: row.to_email, subject: row.subject, body: row.body });
      await sql`select app.reminder_done(${row.id}::uuid)`.execute(db);
      sent += 1;
    } catch (error) {
      // Kept with its error and not retried by itself: Super Admin sees it on Today.
      await sql`select app.reminder_done(${row.id}::uuid, ${(error as Error).message})`.execute(db);
    }
  }
  return { queued: queued[0]?.n ?? 0, sent, failed: rows.length - sent };
}
