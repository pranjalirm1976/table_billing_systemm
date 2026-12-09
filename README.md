# Restaurant POS and QR ordering

Multi-tenant POS for restaurants in India. The design is in [docs/architecture](docs/architecture/README.md). Phase 1 (accounts, staff, devices, Super Admin) and Phase 2 (tables, menu, taxes) are built.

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
npm run dev:worker    # optional: ends trials, deletes old events
```

Emails are not really sent. Read the sign-up codes at http://localhost:54324.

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
| `npx playwright install chromium`, then `npm run test:e2e` | The first day of a restaurant, its menu and its first guests, in real browsers. Leaves test restaurants in the local database |

## Where things are

| Folder | Contents |
|---|---|
| `apps/api` | API and worker. Modules import each other only through their `index.ts` |
| `apps/pos`, `apps/admin` | Web apps |
| `packages/contracts` | Request and response shapes, shared by API and apps |
| `packages/domain` | Calculations without a server: money, reading a menu from a spreadsheet |
| `packages/ui` | Design tokens, form parts, API client |
| `database` | Migrations and scripts. Never edit a migration that was applied; add a new one, then run `npm run db:types` |

## Rules that keep restaurants apart

- Every table with restaurant data has Row Level Security and keys that include `restaurant_id`. A test fails otherwise.
- Only `withTenant()` and `withResolvedTenant()` open transactions for restaurant data.
- Every route declares who may use it. The API does not start otherwise.
- The running API never gets the Supabase secret key or the database owner's password.
