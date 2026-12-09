# Restaurant POS and QR ordering

Multi-tenant POS for restaurants in India. The design is in [docs/architecture](docs/architecture/README.md). Phase 1 (accounts, staff, devices, Super Admin), Phase 2 (tables, menu, taxes) and Phase 3 (guests order by QR code) are built.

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
npm run dev:worker    # optional: ends trials, deletes old events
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
| `npx playwright install chromium`, then `npm run test:e2e` | The first day of a restaurant, its menu, guests who order by phone, and waiters at work, including the built till taking an order without a connection, and a kitchen that cooks from its screen while a print agent prints to a pretend printer that is unplugged on the way, in real browsers. Leaves test restaurants in the local database |
| `npm run test:load` | 200 guests order at 40 tables, on bad connections. Uses the test database |
| `npm run test:random -- 1000 6` | The randomised test: waiters, tills and phones order, move, join, close and lose their connection at random, and every screen must then show what the database holds. 1,000 seeds, 6 at a time. `SEED=n` starts elsewhere; `-- 10,42` repeats exactly those seeds; `DEBUG=1` prints the screens of a failure (slower, so it can cause failures of its own). Uses the test database: run nothing else on it meanwhile |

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
