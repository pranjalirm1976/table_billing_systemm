# Restaurant POS and QR ordering

Multi-tenant POS for restaurants in India. The design is in [docs/architecture](docs/architecture/README.md). Built so far: Phase 1 (accounts, staff, devices, Super Admin), Phase 2 (tables, menu, taxes), Phase 3 (guests order by QR code), Phase 4 (waiters, moving and joining tables), Phase 5 (kitchen screen and printing), Phase 6 (bills, GST, payments, cash drawer), Phase 7 (reports, plans, support, Super Admin) and Phase 8 (setup checklist, help, sample data, data export, accessibility, restore drill), apart from what [07 §7.3](docs/architecture/07-delivery-plan.md) lists as open.

## Run it on your computer

You need Node.js 24 or newer and Docker.

```sh
npm install
cp .env.example .env
npm run infra:up      # PostgreSQL, login service, photo storage and a test mailbox, in Docker
npm run db:migrate
```

Then start each of these in its own terminal:

```sh
npm run dev:api
npm run dev:pos       # restaurant app: http://localhost:5173
npm run dev:admin     # Super Admin:    http://localhost:5174
npm run dev:guest     # guest menu:     http://localhost:5175, opened with a table's code
npm run dev:worker    # ends trials, deletes old events, builds the daily summaries, sends renewal reminders (to the log)
```

Emails are not really sent. Read the sign-up codes at http://localhost:54324.

### Try it with a real phone

The phone and the computer must be in the same Wi-Fi. Say the computer's address is 192.168.1.20:

1. In `.env` set `GUEST_URL=http://192.168.1.20:5175` and restart `npm run dev:api`.
2. Start the guest menu with `npm run dev:guest -- -- --host`.
3. In the restaurant app open Settings, QR ordering, and scan a code from the screen.

Guests can order only while a till or waiter phone is connected and its screen is on.

### Kitchen screen and printers

Open the restaurant app on a tablet in the kitchen, connected under Settings as "Kitchen screen", and sign in as kitchen staff: it opens on the kitchen screen. Tap it once, so the browser allows sound.

Kitchen slips print through the print agent, on a computer in the same network as the printers. Under Settings, Printers, add the printer's address and get a code, then on that computer:

```powershell
node apps/print-agent/src/main.ts enrol http://localhost:5173 ABCD-1234
node apps/print-agent/src/main.ts run
```

It prints ESC/POS over port 9100, the raw port of almost every network thermal printer. A packaged Windows service does not exist yet.

### Bills and payments

A table's screen bills it and takes cash, card or UPI. Cash needs the drawer opened first, on the Cash page. The Bills page finds a bill to print again, send to the guest, or give dishes back.

UPI by the restaurant's own QR needs only its UPI ID, under Settings, General. UPI through a payment gateway is under Settings, Payments. Outside production a test gateway is offered; to pay its newest open QR as a guest would:

```powershell
Invoke-RestMethod -Method Post http://localhost:4000/v1/dev/fake-gateway/latest/pay -ContentType application/json -Body '{}'
```

Gateway keys are stored encrypted with `PAYMENT_SECRETS_KEY` from `.env` (32 random bytes in base64). Without it, no gateway can be connected. Losing it means connecting the gateway again.

The calculation of a bill, with 200 bills worked out as a spreadsheet, is explained for the accountant in [docs/billing](docs/billing/README.md).

### Create a Super Admin

`npx supabase status` shows the local `SECRET_KEY`. In PowerShell:

```powershell
$env:ADMIN_PASSWORD = 'at least 12 characters'
$env:SUPABASE_SECRET_KEY = 'sb_secret_...'
npm run admin:create -- you@example.in "Your Name"
```

Two-step login is set up at the first visit.

## Check it

| Command | What it does |
|---|---|
| `npm run lint` · `npm run typecheck` · `npm run build` | Static checks |
| `npm test` | API, tenant isolation, login service. Uses its own database |
| `npx playwright install chromium`, then `npm run test:e2e` | The first day of a restaurant, its menu, guests who order by phone, and waiters at work, including the built till taking an order without a connection, and a kitchen that cooks from its screen while a print agent prints to a pretend printer that is unplugged on the way, and a cashier's day of bills, payments, a dish given back and a drawer that balances, plus a gateway QR paid by the test gateway, in real browsers. Leaves test restaurants in the local database |
| `npm run test:load` | 200 guests order at 40 tables, on bad connections. `-- 3` runs three such restaurants at once. Uses the test database |
| `npm run db:drill` | Backs up the database, restores it into a new database, checks every table's rows, removes the copy. Times each step. Never changes the source |
| `npm run test:random -- 1000 6` | The randomised test: waiters, tills and phones order, move, join, bill, pay, give dishes back and lose their connection at random, and guests pay the test gateway late, twice or wrongly. Every screen must then show what the database holds, every paisa the gateway took must be recorded once, and no bill may be paid or credited beyond its total. `CODES=1` also counts the refusals by code. 1,000 seeds, 6 at a time. `SEED=n` starts elsewhere; `-- 10,42` repeats exactly those seeds; `DEBUG=1` prints the screens of a failure (slower, so it can cause failures of its own). Uses the test database: run nothing else on it meanwhile |

Putting it online (Supabase, Render, Vercel): [docs/operations/deploy.md](docs/operations/deploy.md). Deploying, restoring and what to do when something breaks: [docs/operations/runbooks.md](docs/operations/runbooks.md).

## Where things are

| Folder | Contents |
|---|---|
| `apps/api` | API and worker. Modules import each other only through their `index.ts` |
| `apps/print-agent` | Collects print jobs from the API and sends them to the printers. Plain Node: it uses the shared shapes and nothing else |
| `apps/pos`, `apps/admin`, `apps/guest` | Web apps. The guest menu must stay small: it uses Preact and no other library |
| `packages/contracts` | Request and response shapes, shared by API and apps |
| `packages/domain` | Calculations without a server: money, reading a menu from a spreadsheet |
| `packages/ui` | Design tokens, form parts, API client |
| `database` | Migrations and scripts. Never edit a migration that was applied; add a new one, then run `npm run db:types` |

## Rules that keep restaurants apart

- Every table with restaurant data has Row Level Security and keys that include `restaurant_id`. A test fails otherwise.
- Only `withTenant()` and `withResolvedTenant()` open transactions for restaurant data.
- Every route declares who may use it. The API does not start otherwise.
- The running API never gets the Supabase secret key or the database owner's password.
