# Runbooks

What to do when something has to be deployed, restored or fixed. Each section starts with the symptom a person reports, then the checks in order, then the fix. Hosting, the mail service and the alert tool are not chosen yet ([02 §2.7](../architecture/02-system-architecture.md)); where a step depends on them it says so.

## Before launch, once

| Step | How |
|---|---|
| Uptime check on `https://api.<domain>/health` every minute | It answers `{"status":"ok"}` only when the database answers too. Alert after 2 failures in a row |
| Error tracking | Sentry or similar on the API and the worker. Alert on any new error, and on more than 20 errors in 5 minutes |
| Log alerts | The API logs JSON; alert on `"level":50` (error). The worker writes one JSON line per job; alert on any line with `"error"`, and when no `"job":"maintenance"` line came for 2 hours |
| Database backups | Supabase daily backups; hourly `pg_dump` while point-in-time recovery is not bought |
| A restore drill | `npm run db:drill` against a copy, then write the time below |
| Secrets in the host's secret store | `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `SUPABASE_SECRET_KEY`, `PAYMENT_SECRETS_KEY`, cookie keys. **Keep a second copy of `PAYMENT_SECRETS_KEY` offline**: without it, every restaurant must connect its gateway again |

## Deploy

1. Wait until CI is green on `main`: lint, types, tests, browser tests.
2. If the release has a new migration, run it first: `npm run db:migrate` with the production `MIGRATION_DATABASE_URL`. Migrations only add; the old API keeps working with the new schema.
3. Build and push the image: `docker build -f apps/api/Dockerfile -t pos-api .` The same image runs the worker with `node apps/api/src/worker.ts`.
4. Replace the API containers one at a time, then the worker. Live screens reconnect by themselves and reload what they show.
5. Deploy the three web apps (Cloudflare Pages). The restaurant app updates itself at its next quiet moment because of the service worker.
6. Check `/health`, sign in to a test restaurant, open a table, send one order.

**Deploy outside service hours** (15:00–18:00 or after 23:30 IST). Never between 19:00 and 22:30 on a Friday or Saturday.

### Roll back

Deploy the previous image and web build. Never roll a migration back: write a new one that undoes it. A rollback is safe because each migration keeps the old code working.

## Restore the database

Use when data is lost or damaged, not when the site is slow.

1. Stop the worker, then put the API in front of a maintenance page, so nothing writes during the restore.
2. In Supabase choose the backup (or a point in time, once bought). Restore it **into a new project or database first**, not over the live one.
3. Check the copy: `MIGRATION_DATABASE_URL=<copy> npm run db:migrate` must say nothing is pending. Compare row counts of `app.orders`, `app.bills` and `app.payments` with the last known numbers.
4. Point `DATABASE_URL` and `MIGRATION_DATABASE_URL` at the copy, start the API, then the worker.
5. Tell the restaurants which time the data goes back to. Bills issued after that time exist on paper and in the payment gateway; enter them again or record them as a note for the accountant.

**Drill.** `npm run db:drill` dumps the database, restores it into a new database on the same server, compares the rows of every app table and removes the copy. It never changes the source. Last run on 10 December 2026 against the development database: 2.2 MB, 69 tables, 29,601 rows; backup 0.6 s, restore 8.4 s, 9.2 s in all. The restore reports 128 errors about objects Supabase itself owns (its `auth` and `storage` schemas); on a new Supabase project those exist already. Repeat the drill every quarter, and when the database grows tenfold.

## Incidents

Severity decides the speed. **Severe**: restaurants cannot take orders or print bills. Answer in 15 minutes, any hour of service. **Serious**: one feature fails for many, or anything fails for one restaurant during service. **Minor**: everything else, next working day.

For every severe incident write five lines afterwards: what happened, who was hit, from when to when, why, what changes so it cannot happen again.

### Nothing loads for anyone

1. `/health` answers? If not, are the API containers running? Restart them.
2. `/health` answers 500: the database is down or full. Supabase status page, then database CPU, disk and connection count in the Supabase dashboard.
3. Connections used up: restart the API containers one at a time. Then find what held them (Supabase "Query performance").

Restaurants keep working meanwhile: the till queues orders and sends them when the server answers again ([05 §5.8](../architecture/05-workflows-realtime-offline.md)). Bills need the server.

### Screens stop updating, but pages load

The live event stream is broken, usually by a proxy that buffers it. Check that responses to `/v1/events` arrive at once (Cloudflare must not buffer `text/event-stream`). Restarting the API is safe; screens reconnect and reload.

### One restaurant: "the app says offline"

1. Their internet: can they open any website? Their phone's 4G as a backup (the setup checklist asks for one).
2. The device under Settings, Devices: if it was removed, connect it again with a new code.
3. Their plan under Super Admin: a suspended restaurant cannot sign in. An ended plan never stops billing.

### Kitchen slips do not print

1. Settings, Printers in the restaurant's app shows each print agent and printer. "Not connected since …" or "Never connected" means the computer with the print agent is off, asleep or off the network: switch it on, and set it never to sleep.
2. "… did not print" with the reason: the printer is off, out of paper or has a new address. Use "Test print" on the same screen. A printer that got a new address from the router needs a fixed address there.
3. Jobs wait and print by themselves once the printer answers. A job may print twice after a power cut; it is marked DUPLICATE.
4. While it is down, the kitchen screen or a waiter reading orders aloud keeps service going.

### A UPI payment through the gateway is paid but not shown

The gateway's signed message records a payment at once, and each API server asks the gateway about unfinished payments every 30 seconds. The bill shows "waiting for the gateway" meanwhile. If the gateway shows the money and the app does not after 10 minutes, record it by hand as UPI with the gateway's reference, then raise it with the gateway.

### A bill is wrong

Never edit a bill. Issue a credit note from the Bills page and a new bill. If the cause is a tax setting, correct it under Settings, Taxes; earlier bills keep their own numbers. If many bills are affected, it is severe: stop and find the cause before more are issued.

### A restaurant asks for its data

The owner downloads everything under Settings, Your data, as a ZIP of spreadsheets. Nobody else can.

### Support needs to see what the restaurant sees

The owner allows a look under Help, Support for up to 24 hours. Super Admin never sees orders, bills or guests otherwise. Each look is in the restaurant's history.

## Failure drills

Run these before the pilot goes live alone, and after each large release. Write the date and the result here.

| Drill | Expected | Last result |
|---|---|---|
| Unplug the till's internet for 5 minutes during orders | Orders queue, nothing lost when it returns | Browser test, every commit |
| Restart the API during service | Screens reconnect in seconds and catch up | Browser and randomised tests |
| Unplug a printer, then plug it in | Jobs wait, then print once | Browser test, every commit |
| Restore the database | Same rows, under 10 minutes for the pilot | 9.2 s, 10 December 2026 (development data) |
| 3 restaurants of 200 guests each order at once | No order lost or doubled | 2,400 orders, 20.6 a second, 99% sent in 0.3 s, 10 December 2026, one computer |
| Turn the gateway off during a payment | The bill stays open; paying again works | Randomised test |
