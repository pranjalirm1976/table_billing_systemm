# 7. Delivery: Folders, Roadmap, Testing, Deployment (Deliverables 13 to 15)

## 7.1 Project folders

```text
/
├─ apps/
│  ├─ api/                     one codebase, two start commands: server and worker
│  │  └─ src/
│  │     ├─ modules/
│  │     │  ├─ orders/
│  │     │  │  ├─ index.ts      the only file other modules may import
│  │     │  │  ├─ routes.ts     HTTP, validation, permission
│  │     │  │  ├─ service.ts    rules and transactions
│  │     │  │  ├─ queries.ts    SQL
│  │     │  │  └─ orders.test.ts
│  │     │  └─ identity/ tenancy/ events/ audit/ menu/ tax/ floor/ qr/
│  │     │     kitchen/ billing/ payments/ printing/ reports/ platform/
│  │     ├─ db/                withTenant(), the only way to open a transaction
│  │     ├─ server.ts
│  │     └─ worker.ts
│  ├─ pos/                     restaurant app (installable)
│  ├─ guest/                   guest menu (small bundle, few dependencies)
│  ├─ admin/                   Super Admin
│  └─ print-agent/             Windows service, from Phase 5
├─ packages/
│  ├─ contracts/               Zod schemas shared by API and apps
│  ├─ domain/                  pure code: money, tax, splits, status rules
│  ├─ ui/                      shared components and design tokens
│  └─ config/                  TypeScript and lint settings
├─ database/
│  ├─ migrations/              SQL from docs/architecture/sql, moved in phase by phase
│  ├─ seeds/                   demo restaurant
│  └─ tests/                   isolation and concurrency tests
├─ e2e/                        Playwright: whole-evening scenarios
├─ infra/
└─ docs/
```

One repository (npm workspaces), because an order change touches contract, API and screens together. `packages/domain` has no database or browser code, so the same tax function runs on the server, on the screen and later offline.

## 7.2 Changes to your phase plan

Your order is sound. I recommend five changes:

| Change | Why |
|---|---|
| Roles and PIN login move from Phase 7 to **Phase 1** | Every endpoint needs a permission. Adding them later means reopening all of them |
| Audit log and event log start in **Phase 1** | History cannot be added afterwards |
| A minimal order inbox moves into **Phase 3** | Without it QR ordering cannot be tested by a human |
| Basic connection resilience moves into **Phase 4** | Restaurant Wi-Fi is bad on day one |
| A pilot restaurant **watches from Phase 3 and runs in parallel from Phase 5** | Waiting until Phase 8 for real use means learning the biggest lessons last |

Durations assume one experienced full-time developer. They are planning estimates, so re-estimate after Phase 2.

```mermaid
gantt
    title Roadmap in weeks from start
    dateFormat YYYY-MM-DD
    axisFormat W%W
    section Build
    1 Foundation          :p1, 2027-01-04, 4w
    2 Tables and menu     :p2, after p1, 3w
    3 QR ordering         :p3, after p2, 3w
    4 Orders, real time   :p4, after p3, 4w
    5 Kitchen, printing   :p5, after p4, 3w
    6 Billing, payments   :p6, after p5, 6w
    7 Reports, platform   :p7, after p6, 3w
    8 Hardening, launch   :p8, after p7, 4w
    section Pilot
    Observe a restaurant  :o1, after p2, 10w
    Run beside their POS  :o2, after p5, 9w
    Sole system           :o3, after p7, 4w
```

## 7.3 Phases

### Phase 1: Foundation (4 weeks)

| | |
|---|---|
| **Features** | Sign-up, login, restaurant and branch profile, staff, roles, device enrolment, PIN, trial, minimal Super Admin (list, suspend, change plan) |
| **Database** | 0001–0004 |
| **Backend** | Fastify, `withTenant()`, permission on every route, idempotency, event stream, audit, worker |
| **Frontend** | Design tokens, app shell, login, PIN screen, staff and settings |
| **Depends on** | Domain name; Supabase in Mumbai; hosting account |
| **Testing** | Isolation suite over every table; PIN lockout; revoked device; **spikes**: pooled connection with tenant setting, `NOTIFY` through Supabase, streaming through Cloudflare and the load balancer, reaching the app from Jio and Airtel |
| **Done when** | Two test restaurants cannot see each other by any endpoint, CI fails for an unprotected table, and an event reaches a second browser in under 1 second from a deployed server |

**State on 9 December 2026**

| Part | State |
|---|---|
| Two restaurants cannot see each other by any endpoint | Done, automated test |
| CI fails for an unprotected table | The test exists and passes locally; the CI workflow has not run yet, because there is no GitHub repository |
| Event reaches a second browser in under 1 second from a deployed server | **Open.** Works between two browsers locally; needs the hosting accounts |
| Streaming through Cloudflare and the load balancer; Jio and Airtel | **Open**, same reason |
| pg-boss | Not needed yet. Photos are processed within the request, and a timer is enough for maintenance. It comes with the first job that must survive a restart |
| Manager PIN for approvals | Moved to Phase 4, with the first action that needs it |

### Phase 2: Tables and menu (3 weeks)

| | |
|---|---|
| **Features** | Areas, tables, status, seat a party; categories, dishes, variants, modifiers, images, tax groups, stations, sold out, spreadsheet import |
| **Database** | 0005, 0006 |
| **Backend** | Menu as one cached document, image processing, import with preview |
| **Frontend** | Floor, menu editor, sold-out list, settings for tax and tables |
| **Depends on** | Phase 1; three real menus from restaurants |
| **Testing** | Import of real, messy menus; two people editing; tax rate change on a future date |
| **Done when** | A real 100-dish menu is live within 60 minutes, and a phone shows a status change live |

**State on 9 December 2026**

| Part | State |
|---|---|
| A status change shows live on another screen | Done between browsers on one computer, automated test. From a deployed server: **open**, as in Phase 1 |
| A 100-dish menu within 60 minutes | **Open.** An invented, deliberately messy sheet of 104 dishes imports in the automated test. No real restaurant menu has been tried |
| Two people editing; tax rate change on a future date | Done, automated tests |

### Phase 3: QR ordering (3 weeks)

| | |
|---|---|
| **Features** | QR generation, printable sheets, rotation; guest menu, cart, customisation, submission, approval modes, call waiter; simple order inbox on the POS |
| **Database** | 0007 |
| **Backend** | Join, the order transaction in [05 §5.4](05-workflows-realtime-offline.md), rate limits, heartbeat pause |
| **Frontend** | Guest app; order inbox with sound |
| **Depends on** | Phase 2 |
| **Testing** | Table 3 scenario in parallel; retries with the network cut at each step; scans on cheap Android phones and old iPhones; load test of 200 guests |
| **Done when** | Ten people at three tables order for 30 minutes on mobile data with no lost or doubled order, and the menu appears in under 2.5 s on 4G |

State on 9 December 2026:

| Part | State |
|---|---|
| Table 3 scenario in parallel | Done, automated test: one visit, four orders, numbered 1 to 4 |
| Retries with the network cut | Done. In the browser test the answer gets lost three times and the page is reloaded; one order exists |
| Load test of 200 guests | Done on one computer, `npm run test:load`: 800 orders at 40 tables with repeated sending, none lost or doubled, 99% sent in under 0.2 s |
| Menu in under 2.5 s on 4G | About 1.3 s with Chrome imitating slow 4G and a slow phone, against a local server. **Open** from a deployed server |
| Cheap Android phones and old iPhones | **Open.** The whole flow passes in the engines of Chrome and Safari on a computer, not on real phones |
| Ten people at three tables for 30 minutes on mobile data | **Open.** Needs the hosting accounts and a restaurant |
| Restaurant's logo and colour on the guest menu; interface in Hindi | Moved to Phase 8, before the pilot. Hindi names of dishes are shown |

### Phase 4: Orders and real time (4 weeks)

| | |
|---|---|
| **Features** | Waiter ordering, order history, cancellation rules, manager PIN, transfer, merge, running bill, guest order tracking, queued orders during short drops |
| **Database** | No new tables; cancellation flows |
| **Backend** | Transfer and merge transactions, catch-up endpoint, snapshots |
| **Frontend** | Table screen, waiter phone layout, connection status, outbox in IndexedDB |
| **Depends on** | Phase 3 |
| **Testing** | Randomised test: many clients act, drop and reconnect, then every screen must equal the database; merge while ordering |
| **Done when** | That test passes 1,000 runs, and a waiter new to the app places a correct order within 10 minutes |

State on 9 December 2026:

| Part | State |
|---|---|
| Waiter ordering, table screen, phone layout | Done. One table screen for till and phone: dishes with search, short codes and a "Popular" list, new dishes kept per table until sent, the party's orders and running total |
| Cancellation rules, manager PIN | Done. Free while nothing is started and under 5 minutes, otherwise a manager's PIN on the same device; the PIN travels in the request instead of a separate approval token ([04 §4.5](04-api-auth-security.md)) |
| Transfer, join, merge, free one table | Done, automated tests, including orders that race with a merge |
| Order history | Done: today for everyone, other days with `reports.view` |
| Guest order tracking | Done: phones follow moves and merges, and see dishes taken back |
| Queued orders during short drops | Done: outbox in IndexedDB, offline reload of the built till in the browser test |
| Catch-up endpoint, snapshots | Not needed: a new connection says `hello` with the current number and screens reload what they show ([05 §5.8](05-workflows-realtime-offline.md)) |
| Randomised test, 1,000 runs | Done: 1,000 of 1,000 passed, `npm run test:random -- 1000 6`, with 24,909 orders, 3,945 joins and merges, 2,550 moves, 4,403 dropped connections and 1,437 outages. Earlier runs found four real faults, all fixed with their own tests: an order renamed when its table closed, a phone not told of its new visit, calls made after a visit ended never reaching the phone, and the wrong table named when a close waited for a move. On one computer, against a local database |
| A waiter new to the app places a correct order within 10 minutes | **Open.** Needs a real person; the browser test takes the same path in a few seconds |

### Phase 5: Kitchen and printing (3 weeks)

| | |
|---|---|
| **Features** | Kitchen screen, stations, timers, late alerts, ready alerts, one-tap mode, print agent, kitchen tickets, cancellation tickets |
| **Database** | 0008 |
| **Backend** | Routing, status changes, print queue and agent protocol |
| **Frontend** | Kitchen display, printer setup and test print |
| **Depends on** | Phase 4; buy two common thermal printers (58 mm and 80 mm) |
| **Testing** | Printer unplugged, out of paper, agent restarted mid-job; 8 hours of continuous display |
| **Done when** | 100 orders print exactly once on the right printer, and the pilot kitchen uses it for one evening beside its old system |

A known limit: if power fails between printing and confirming, a job may print twice. It is then marked DUPLICATE, because a repeated ticket is better than a missing one.

State on 9 December 2026:

| Part | State |
|---|---|
| Tickets and stations | Done. Confirmed orders split into one ticket per station, numbered per day; status on each dish, the ticket shows its slowest. Guests' orders reach the kitchen only once accepted |
| Kitchen screen | Done. Dark, 64 px and larger targets, station tabs remembered on the tablet, oldest first, minutes and "Late" from the station's limit, Start then Ready or one tap, undo for 60 seconds, one dish ready, "Cannot make" with sold out for today, print again, "To make now" totals, sound for new tickets after one tap. Kitchen screens are not locked when idle |
| Ready alerts | Done. "Ready in the kitchen" on the floor and the orders page, counted in the badge and rung like a waiting order, "Served" in one tap. Dish status on the table screen and the guest's phone. Late tickets turn red but do not ring |
| Print queue and agent protocol | Done. Long polling, one agent per job, results only from the agent that holds it, DUPLICATE after 60 seconds without an answer and on every copy, cancellation slips only where a slip was printed. A print agent's key opens nothing but the queue |
| Print agent | Done as a Node program (`apps/print-agent`): ESC/POS for 58 and 80 mm, paper sensor, a second try, back-off while the API is away. **Open:** a Windows service and installer |
| Printer setup, test print, failed-print banner | Done, with "Print again" on the kitchen screen and the till |
| Printer unplugged, out of paper, agent restarted mid-job | Done, automated against a pretend printer on port 9100, also in the browser test with a real agent |
| 100 orders print exactly once on the right printer | Done against pretend printers on two stations. **Open:** the two real printers (58 and 80 mm) |
| 8 hours of continuous display | **Open.** Needs a tablet left running; the screen refreshes from events and every 60 seconds |
| Pilot kitchen, one evening beside its old system | **Open.** Needs the restaurant |

### Phase 6: Billing, GST, payments (6 weeks)

| | |
|---|---|
| **Features** | Preview, discounts, both splits, issue, void and re-issue, credit notes, printing, PDF, receipt link, WhatsApp share, cash, card, UPI both ways, mixed payment, refunds, cash shifts |
| **Database** | 0009, then 0010 and 0011 as built |
| **Backend** | Tax engine, numbering, gateway adapter, webhooks, reconciliation job |
| **Frontend** | Bill and payment screens, find and reprint, shift open and close |
| **Depends on** | Phase 5; **a chartered accountant**; a gateway test account (apply during Phase 4, approval takes time) |
| **Testing** | At least 200 bills calculated by hand or spreadsheet; random bills checked for "parts equal the total"; two tills racing; webhook late, repeated, missing, forged, wrong amount |
| **Done when** | The accountant signs off the documents, a simulated day balances to the paisa, and no test can create money or hide it |

State on 9 December 2026:

| Part | State |
|---|---|
| Tax engine, numbering | Done in `packages/domain`: prices with or without tax, discounts spread over dishes, round-off to the rupee, bills of supply and receipts; numbers without gaps in one series per till and financial year, also when two tills bill one table at once |
| Bills | Done. Preview and issue use the same code; discounts with a manager's PIN above the cashier's limit; split by dish into several bills; business guest with GSTIN; void with a reason, and void and issue again |
| Payments | Done. Cash with change, card, UPI by the restaurant's own QR, part payments and equal shares, mixed methods. A bill cannot be paid twice, also from two tills at once |
| UPI through a gateway | Done against a test gateway: signed webhooks, which only start a check; the check job; "Check now"; expiry after 10 minutes; late, double and wrong-amount payments kept as extra money to hand back. **Open:** the Razorpay adapter (needs the test account), refunds through the gateway, a setting for the public webhook address (the screen shows the API's own address) |
| Credit notes, refunds | Done. Dishes given back under their own number, with their share of tax and discount, the notes of a bill adding up to it exactly; money back from the drawer or by UPI, or owed until handed back; manager's PIN |
| Printing, PDF, receipt link, WhatsApp | Done. Bills and credit notes print through the Phase 5 queue; a PDF; an unguessable receipt link that stops working when the bill is voided; a WhatsApp link the cashier sends. **Open:** the PDF has no Hindi letters (see 02, the PDF risk) |
| Cash drawer | Done. Opening float, money taken out or put in with a reason, blind count at close, "₹X short" or "more than expected", past shifts for managers |
| 200 bills calculated by hand | Done as a spreadsheet: [docs/billing/sample-bills.csv](../billing/sample-bills.csv), two checked line by line, and a test that the code gives the same 200 answers. The calculation is explained for the accountant in [docs/billing](../billing/README.md) |
| Random bills, "parts equal the total" | Done: random bills, splits and credit notes in the domain tests; random credit notes, hand-backs and gateway payments, paid late, twice, wrongly or without a webhook, in `npm run test:random`. After each run every paisa the gateway took is recorded exactly once, and no bill is paid or credited beyond its total |
| A simulated day balances to the paisa | Done in the browser test: a cashier's day with cash, a discount, UPI, change, a dish given back and the drawer counted at close, which matches |
| **Accountant's sign-off** | **Open.** The documents, rounding, discounts on prices with tax, and the credit-note process wait for a chartered accountant; the questions are in [docs/billing](../billing/README.md) |

WhatsApp sharing starts as a link the cashier sends from the restaurant's own WhatsApp, which costs nothing. Automatic messages come later and cost [about ₹0.115–0.145 each](https://m.aisensy.com/blog/whatsapp-pricing-update-october-2026/) plus tax.

### Phase 7: Reports and platform (3 weeks)

| | |
|---|---|
| **Features** | Dashboard, all reports, GST summary, leakage report, export, feedback; full Super Admin, plan limits, reminders, support tickets |
| **Database** | 0012, 0013 |
| **Backend** | Nightly summaries that can be rebuilt, plan checks, subscription jobs |
| **Frontend** | Dashboard, reports, Super Admin |
| **Depends on** | Phase 6, with real pilot data |
| **Testing** | Every report equals a direct sum of bills; midnight and 31 March boundaries; expiry during service |
| **Done when** | The pilot owner's own totals match the reports for 7 days |

State on 10 December 2026:

| Part | State |
|---|---|
| Reports | Done: sales, dishes, hours, tables, staff, payments with cash drawers, discounts, QR and waiter, GST, leakage, feedback. Any range of business days up to a year; a spreadsheet of each |
| GST summary | Done: documents, tax by rate (B2B, B2C, less credit notes), HSN and SAC, every number issued with the voided ones, B2B invoices. By the date on the document. **Open:** the accountant's review, together with Phase 6 |
| Leakage report | Done: voids (printed before or not), tables closed without payment, dishes taken back after cooking started, bills printed again, credit notes, drawers that did not match |
| Dashboard | Done: today against the same weekday last week at the same time, the last 30 days, what needs attention, what sells, where money may leak, the latest payments |
| Feedback | Done: stars and a comment on the guest's phone once the visit has closed |
| Nightly summaries | Done, rebuilt hourly for the last 7 closed days; also the platform's usage per day |
| Every report equals a direct sum of bills | Done: an evening with cash, UPI, a discount, a void, a credit note, a QR order, a dish taken back after cooking started and a table that left without paying; each report adds up to the same bills. Midnight and 31 March tested by moving bills to 23:30 and 01:30 |
| Plan limits | Done: the kitchen screen, gateway UPI and the reports beyond Sales and GST need Professional. Refused by the API, hidden in the app. After a plan ends, those stop; billing, reports and data stay |
| Reminders | Done: 7, 3 and 1 days before a plan ends, once each, to every owner; skipped once renewed; shown under Settings, Plan. **Open:** no mail service is chosen, so the worker writes them to the log, and Super Admin sees the unsent ones on Today |
| Support tickets | Done both ways, with a time-limited look the owner allows (at most 24 hours), each look in the restaurant's history |
| Super Admin | Done: Today (who to call), restaurants with filters and a profile (owner, setup steps, use, payments, questions), recording renewals, plan versions, support, analytics, its own audit |
| Expiry during service | Done: a plan that ends mid-evening turns off paid features only at the next business day (Phase 1 test), and an ended plan never stops billing (this phase's test) |
| The pilot owner's totals match for 7 days | **Open.** Needs the restaurant |

### Phase 8: Hardening and launch (4 weeks)

| | |
|---|---|
| **Features** | Onboarding checklist, help pages, demo mode, data export |
| **Database** | Index tuning from real queries |
| **Backend** | Load fixes, alerts, runbooks |
| **Frontend** | Speed, accessibility, Hindi review by a native speaker |
| **Depends on** | Pilot restaurant willing to switch fully |
| **Testing** | Load at 3 times the expected peak; outside security test; timed restore; failure drills |
| **Done when** | One restaurant runs 14 days as its only system with no lost order and no wrong bill, two more are onboarded by someone other than you, and one pays |

State on 10 December 2026:

| Part | State |
|---|---|
| Onboarding checklist | Done: twelve steps on a Setup page, each worked out from the data rather than ticked by hand, apart from "no GST" and "backup internet". The next four on the home screen. Super Admin sees the same progress on each profile |
| Help pages | Done: guides for each role in the app's main menu, with questions to support. **Open:** the guides are short; write more from the pilot's real questions |
| Demo mode | Done as sample data: twelve dishes and six tables marked "Sample", added and removed in one tap. A separate demo restaurant was not needed |
| Data export | Done: Settings, Your data; a ZIP with a spreadsheet per table, secrets left out, audited, tested that no other restaurant's rows appear |
| Index tuning from real queries | **Open.** Needs weeks of real use; Supabase "Query performance" then shows the slow ones. Under the load test every request stayed fast without new indexes |
| Load fixes | None needed yet. `npm run test:load -- 3`: three restaurants of 200 guests ordered 2,400 times at 20.6 orders a second, with lost answers resent, none lost or doubled; 99% of orders answered in 0.3 s. That is 3 times the peak of about 300 busy branches ([02 §2.6](02-system-architecture.md)), on one laptop. **Open:** 12,000 open connections, which needs a deployed server and a load tool on another machine |
| Alerts | Written as a list in the [runbooks](../operations/runbooks.md). **Open:** they need the hosting and the alert service chosen |
| Runbooks | Done: [deploy, roll back, restore, incidents, failure drills](../operations/runbooks.md) |
| Timed restore | Done: `npm run db:drill`, 9.2 s for the development database (69 tables, 29,601 rows), every table checked |
| Speed | The till's script from 673 KB to 522 KB; back-office pages load when first opened |
| Accessibility | Done: an axe check (WCAG 2.1 A and AA) of 15 screens in the browser tests: floor, seating a table, menu, staff, bills, dashboard, reports, settings, setup, help and the Super Admin login; table tiles and dish buttons now say their whole state to a screen reader |
| Hindi review by a native speaker | **Open.** Needs a person |
| Outside security test | **Open.** Needs a company and a deployed copy |
| 14 days as the only system, two onboarded by others, one paying | **Open.** Needs the pilot restaurant |

### Phase 9: Advanced (by demand)

| Order | Feature | Reason for the position |
|---|---|---|
| 1 | Offline till (stage 2) | The most likely reason to refuse a cloud POS |
| 2 | Takeaway | Small step; schema is ready |
| 3 | Inventory and recipes, low stock, wastage | What owners will pay Premium for |
| 4 | Multi-branch | When a pilot customer opens a second one |
| 5 | Customer profiles, loyalty, WhatsApp | Needs months of data and the consent process |
| 6 | Reservations, waiting list | |
| 7 | Purchases, suppliers, expenses | Builds on inventory |
| 8 | Delivery management | Crowded market, heavy support |

Each gets its own short requirements document. The same seven headings apply: features, database, backend, frontend, dependencies, testing, completion.

**One warning.** Delivery-app integration (Swiggy, Zomato) is not in your list. Competitors include it, and restaurants that earn much of their income there may ask for it first. It requires partner approval. For the launch, target restaurants that live from dine-in, and ask about this in every pilot interview.

## 7.4 Testing strategy

| Level | What | When |
|---|---|---|
| Pure logic | Money, tax, splits, status rules, including randomised cases | Every save |
| Database | Isolation, constraints, races, on a real PostgreSQL. Never mocked: the rules under test live there | Every commit |
| API | Each route: allowed, not allowed, wrong restaurant, repeated key | Every commit |
| Migrations | Applied to a copy with production-like data, timed | Before merge |
| Whole system | Playwright plays an evening: guest, waiter, kitchen and till browsers together | Before merge, short; nightly, long |
| Bad network | The same evening with delays, drops and repeated requests | Nightly |
| Devices | A ₹8,000 Android phone, an old iPhone, Windows till, two printers | Before release |
| Load | k6: dinner rush at 3 times peak | Before launch, then quarterly |
| People | A waiter and a cook who have never seen it | Each phase from 3 onwards |

Always tested, whatever the schedule pressure: **tenant isolation, bill totals, payments.** Coverage percentages elsewhere matter less.

## 7.5 Deployment

```mermaid
flowchart LR
    PR["Pull request"] --> CI["Lint, types, tests,<br/>isolation check"]
    CI --> M["Merge to main"]
    M --> ST["Staging:<br/>own Supabase project"]
    ST --> E["Evening scenario runs"]
    E --> AP["You approve"]
    AP --> MIG["Migrate production"]
    MIG --> D["Replace API servers<br/>one at a time"]
    D --> W["Publish web apps"]
    W --> H["Health checks,<br/>automatic rollback"]
```

| Environment | Purpose | Data |
|---|---|---|
| Local | Development | Demo restaurant, PostgreSQL in Docker |
| Staging | Rehearsal | Invented. Never copied from customers |
| Production | Real | Mumbai |

- **Database changes in two steps:** add the new, release code that uses it, remove the old in a later release. Old and new servers then run side by side, and code can be rolled back without touching data.
- **Release window 04:00–08:00 IST**, never Friday to Sunday except for emergencies.
- **Tills are not updated mid-shift.** The POS downloads an update and applies it at the next PIN login or when idle. The API supports the previous app version for 14 days.
- **Feature switches per restaurant**, so a new feature goes to the pilot first.

**Alerts that wake you:** API down, database unreachable, error rate above 2%, any bill or payment failing on a server error, webhook backlog older than 5 minutes, a branch losing all devices during its opening hours, backup missing. Everything else waits for morning.

**Runbooks to write before launch:** restore the database, roll back a release, gateway outage, Supabase outage or block, lost till, suspected leak of data.

## 7.6 Main risks

| Risk | Likelihood | Effect | Response |
|---|---|---|---|
| Restaurants will not leave their current POS | High | No business | Start with those on paper or Excel; offer free menu setup; run in parallel |
| Support consumes all your time | High | Development stops | Onboarding checklist, in-app self-tests for printer and network, pilot limited to 5 |
| Wrong GST treatment | Medium | Customers penalised | Accountant sign-off; rates as data; immutable bills |
| Tenant data leak | Low | Company-ending | Four layers and a permanent test suite |
| Supabase blocked or down | Low | Full outage | Browsers never use it directly; off-site backups; plain PostgreSQL can move |
| Printer and Wi-Fi variety | High | "Your software is broken" | Recommended hardware list; agent with diagnostics |
| One developer | High | Everything stops if they are ill | Runbooks, plain technology, a second person with access |
| Scope growth | High | Never launching | Nothing from Phase 9 before a paying customer |
