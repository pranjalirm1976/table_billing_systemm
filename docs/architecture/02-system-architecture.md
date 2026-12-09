# 2. System and Module Architecture (Deliverables 2 and 3)

## 2.1 High-level diagram

```mermaid
flowchart TB
    subgraph Restaurant
        POS["POS terminal"]
        WTR["Waiter phone"]
        KDS["Kitchen screen"]
        PA["Print agent"] --> PRN["Thermal printers"]
    end
    G["Guest phone, 4G"]
    SA["Super Admin"]

    subgraph Edge["Cloudflare, your own domain"]
        CDN["CDN, firewall, rate limits"]
        WEB["3 static web apps"]
    end

    subgraph API["Node.js modular monolith, Mumbai"]
        HTTP["HTTP API"]
        SSE["Live event stream"]
        WRK["Background worker"]
    end

    subgraph SB["Supabase, Mumbai"]
        PG[("PostgreSQL 17 with RLS")]
        AUTH["Auth"]
        STO["Storage"]
    end

    RZP["Restaurant's own payment gateway account"]
    MSG["WhatsApp and email"]

    POS & WTR & KDS & G & SA --> CDN
    PA --> CDN
    CDN --> WEB
    CDN --> HTTP
    CDN --> SSE
    HTTP --> PG
    HTTP --> AUTH
    HTTP --> STO
    PG -- "notify" --> SSE
    WRK --> PG
    WRK --> MSG
    RZP -- "signed webhook" --> CDN
    HTTP --> RZP
```

**The rule that shapes everything: browsers talk only to your domain.** No browser connects to Supabase directly. The API is the only door to data.

## 2.2 Decisions and reasons

| # | Decision | Why | What it costs |
|---|---|---|---|
| D1 | **Modular monolith** | Placing an order touches tables, menu, orders, kitchen and events in one transaction. Across services that becomes distributed-failure handling for no benefit at this size | Module boundaries need discipline (2.4) |
| D2 | **Browsers never reach Supabase** | Billing rules cannot live in a browser. Also, Indian ISPs [blocked `supabase.co`](https://wowsql.com/blog/supabase-blocked-india) in February 2026; access was reported restored on 4 March. Apps calling it from the browser went down. Yours would not have | You write endpoints instead of using the automatic ones |
| D3 | **Fastify** instead of Express | Validation, typed routes and structured logging are built in, and it stays a thin library. NestJS is also good, but adds a framework to learn | Fewer tutorials than Express |
| D4 | **Keep Supabase** for PostgreSQL, Auth and Storage | Managed database in Mumbai, backups, and a login system you do not write. All of it is standard PostgreSQL, so leaving is possible | Vendor dependency, limited by D2 |
| D5 | **Server-Sent Events from the API**, not Supabase Realtime | See 2.3 | You own about 200 lines of streaming code |
| D6 | **Cloudflare Pages** instead of Vercel | The apps are static files. Vercel's strengths are for server rendering, and it bills per seat for commercial use | Slightly less polished previews |
| D7 | **API hosted in Mumbai**, next to the database | An order runs about 15 queries. From Singapore each adds roughly 60 ms, so nearly a second per order | Fewer budget hosts to choose from |
| D8 | **No Redis, no message broker** | PostgreSQL covers the job queue (pg-boss), events and locks at this scale | Revisit at about 1,000 branches |
| D9 | **SQL migrations with Kysely** for typed queries | The safety is in constraints, RLS and triggers. ORMs such as Prisma hide or fight those | More SQL knowledge needed |
| D10 | **Money as integer paise** | `0.1 + 0.2` is not `0.3` in floating point | Formatting at the edges |
| D11 | **IDs made by the client (UUIDv7)** | Makes retries safe now and offline work possible later | None worth noting |
| D12 | **Each restaurant uses its own gateway account** | Money never passes through you, which keeps you away from payment-aggregator regulation | One more onboarding step |

## 2.3 Why not Supabase Realtime

| | Supabase Realtime (Broadcast) | **SSE from our API** | Own WebSocket server |
|---|---|---|---|
| Works if `supabase.co` is blocked | Only with the $10/month custom domain | **Yes** | Yes |
| Guest authorisation | Needs a second token system | **Same cookie as the API** | Same cookie |
| Cost of connections | [500 included, then $10 per 1,000](https://supabase.com/pricing.md) | **Included in the server** | Included |
| Direction | Two-way | Server to browser, all we need | Two-way |
| Reconnect and resume | You write the catch-up | **Built into the browser** (`Last-Event-ID`) | You write it |

Commands already travel over normal HTTP, with validation and retry. Only notifications need to be pushed. Whichever transport is used, the stored event log is what makes it reliable ([05 §5.8](05-workflows-realtime-offline.md)), so this choice can be reversed later in one module.

## 2.4 Module architecture

```mermaid
flowchart LR
    subgraph Core
        ID["identity"]
        TEN["tenancy"]
        EV["events"]
        AUD["audit"]
    end
    subgraph Restaurant
        MENU["menu"]
        TAX["tax"]
        FLOOR["floor"]
        QR["qr"]
        ORD["orders"]
        KIT["kitchen"]
        BILL["billing"]
        PAY["payments"]
        PRINT["printing"]
        REP["reports"]
    end
    PLAT["platform"]
    QR --> FLOOR
    QR --> ORD
    ORD --> MENU
    ORD --> FLOOR
    ORD --> KIT
    BILL --> ORD
    BILL --> TAX
    BILL --> FLOOR
    PAY --> BILL
    KIT --> PRINT
    BILL --> PRINT
    REP --> BILL
    PLAT --> TEN
```

Every restaurant module may also use the four core modules.

**Rules, enforced by a lint check in CI:**

1. A module exposes one `index.ts`. Importing another module's internals fails the build.
2. Only the owning module writes its tables. Reports may read any table.
3. Arrows go one way. `orders` never imports `billing`.
4. A function that changes data receives the open transaction from its caller, so one request is one transaction.
5. Calls to outside services (gateway, WhatsApp) never run inside a transaction. They run from the worker, or before and after it.

| Module | Owns | Key responsibilities | Rules it must never break |
|---|---|---|---|
| **identity** | users, staff, roles, devices, sessions | Login, PIN, enrolment, permission checks | A PIN works only on an enrolled device |
| **tenancy** | restaurants, branches, registrations | Onboarding, settings; opens every tenant transaction | No query without a tenant |
| **events** | domain_events, counters | Ordered log, live stream, catch-up | Event is written in the same transaction as the change |
| **audit** | audit_logs | Append-only trail | No update or delete rights exist |
| **menu** | categories, items, variants, modifiers | Editing, import, images, availability | Price exists in exactly one place |
| **tax** | tax groups and rates | Dated rates; pure calculation function | No rate in code |
| **floor** | tables, areas, sessions | Open, transfer, merge, release | One live session per table |
| **qr** | qr_codes, guests, requests | Resolve, join, rotate, pause, rate-limit | A scan alone changes nothing |
| **orders** | orders, items, cancellations | Both sources, approval, cancellation | Server prices everything |
| **kitchen** | stations, tickets | Routing, status, timers | Status moves forward; undo is audited |
| **billing** | bills, discounts, credit notes | Totals, split, issue, void | Issued means frozen |
| **payments** | payments, refunds, shifts | Cash, UPI, webhooks, reconciliation | Only staff or the gateway can mark money received |
| **printing** | printers, print_jobs | Queue, agent protocol, reprint | Copies say DUPLICATE |
| **reports** | daily summaries | Live today, stored history | Never writes business data |
| **platform** | plans, subscriptions, tickets | Super Admin | No access to orders or customers |

### How each module is used under pressure

- **Dashboard** reads today live and earlier days from summaries. A 30-day chart therefore costs 30 rows, not 30,000 bills.
- **Tables** status is derived from the live session, so it cannot disagree with the orders. Only `reserved`, `cleaning` and `blocked` are set by hand.
- **Kitchen** tickets split automatically by station. If nobody configures stations, everything goes to one default station and it still works.
- **Printing** uses a small Windows program that connects *out* to the API and waits for jobs. It avoids Chrome's newer [permission prompt for local-network access](https://developer.chrome.com/blog/local-network-access), router settings and print dialogs. Until Phase 5, printing uses the normal browser dialog.

## 2.5 How a future feature attaches

| Future feature | Attaches through | Change to existing modules |
|---|---|---|
| Recipes and automatic stock deduction | Listens to `order.confirmed` and `order.item_cancelled` | None |
| Low-stock to sold-out | Calls the menu availability function | None |
| Suppliers, purchases, wastage, expenses | New modules with their own tables | None |
| Loyalty | Listens to `bill.settled`; redeems as a discount row | None |
| Reservations, waiting list | New module; calls floor to open a session | New table status source |
| Takeaway, delivery | `orders.order_type` exists and the session is optional | New intake screens |
| Multi-branch | `branch_id` is on all operational data already | Branch switcher, price overrides |
| WhatsApp | Worker job listening to events | None |
| Offline billing | Client IDs and per-terminal invoice series exist | New sync module, [05 §5.10](05-workflows-realtime-offline.md) |

## 2.6 Will it hold? A rough calculation

Assume a busy branch with 25 tables, 3 orders per table per hour and 40 connected devices at peak.

| | 100 branches | 1,000 branches |
|---|---|---|
| Orders per second, all at peak | about 2 | about 21 |
| Database statements per second | a few hundred | 1,000 to 3,000 |
| Open live connections | 4,000 | 40,000 |
| API servers | 2 small | 4 to 6 medium |
| Database | 2 GB RAM | 8 to 16 GB RAM, plus a read replica for reports |

These are estimates to be replaced by load-test results in Phase 8. The first thing likely to strain is connection count, and adding API servers fixes that.

## 2.7 Running cost

| | Pilot (1–5 restaurants) | Production (about 50) |
|---|---|---|
| Supabase Pro, Small compute | $30 | $30 |
| Point-in-time recovery | Not yet; hourly dumps instead | $100 |
| API hosting in Mumbai | about $12, one server | about $50, two containers and a load balancer |
| Cloudflare, error tracking, email | $0–10 | about $20 |
| **Per month** | **about $50** | **about $200** |

Supabase figures come from its [pricing page](https://supabase.com/pricing.md). Hosting and the rest are estimates; get quotes in Phase 1.

## 2.8 Final stack

| Layer | Choice |
|---|---|
| Web apps | React, TypeScript, Vite, Tailwind CSS, TanStack Query and Router. The guest menu is built with Preact, which is compatible and needs 16 KB instead of 77 KB |
| Local storage | IndexedDB through Dexie, service worker |
| API | Node.js LTS, Fastify, Zod for validation shared with the web apps |
| Data | PostgreSQL 17 (Supabase), Kysely, plain SQL migrations |
| Jobs | pg-boss |
| Login | Supabase Auth behind the API for email accounts; our own device and PIN sessions |
| Images | Any S3-compatible storage (Supabase Storage locally; Supabase or Cloudflare R2 in production), served through Cloudflare on your domain. The browser shrinks a photo, the API re-encodes it |
| Receipts | ESC/POS for thermal printers; a hosted receipt page; PDF made by the worker |
| Hosting | Cloudflare Pages; API container on AWS Mumbai |
| Monitoring | Sentry, uptime checks, structured logs |

**One PDF risk to test early:** Hindi text needs correct letter shaping, and many PDF libraries and most thermal printers get it wrong. Printers will need the text sent as an image. Prove both in Phase 6 before designing receipts.
