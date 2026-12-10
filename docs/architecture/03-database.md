# 3. Database (Deliverables 4 and 5)

The complete schema, with every column, type, key, constraint and index, is in twelve migration files, all in [database/migrations/](../../database/migrations/). This document explains them.

| Migration | Contents | Phase |
|---|---|---|
| [0001_foundation](../../database/migrations/0001_foundation.sql) | Database roles, tenant helper, RLS procedure | 1 |
| [0002_tenancy_identity](../../database/migrations/0002_tenancy_identity.sql) | Restaurants, branches, staff, roles, devices, enrolment codes | 1 |
| [0003_platform](../../database/migrations/0003_platform.sql) | Plans, subscriptions, support, Super Admin sessions | 1 |
| [0004_events_audit](../../database/migrations/0004_events_audit.sql) | Event log, audit log, idempotency | 1 |
| [0005_menu_tax](../../database/migrations/0005_menu_tax.sql) | Taxes, stations, menu | 2 |
| [0006_tables_qr_sessions](../../database/migrations/0006_tables_qr_sessions.sql) | Tables, sessions, QR codes, guests | 2–3 |
| [0007_orders](../../database/migrations/0007_orders.sql) | Orders, and what QR ordering needs | 3–4 |
| [0008_kitchen_printing](../../database/migrations/0008_kitchen_printing.sql) | Kitchen tickets, printers, print jobs | 5 |
| [0009_billing_payments](../../database/migrations/0009_billing_payments.sql) | Bills, payments, refunds, shifts | 6 |
| [0010_credit_balance](../../database/migrations/0010_credit_balance.sql) | What a bill still asks for after credit notes | 6 |
| [0011_gateway_checks](../../database/migrations/0011_gateway_checks.sql) | Which gateway payments to ask about | 6 |
| [0012_feedback_reporting](../../database/migrations/0012_feedback_reporting.sql) | Feedback, summary of each closed day | 7 |
| [0013_platform_operations](../../database/migrations/0013_platform_operations.sql) | Renewal reminders, onboarding counts, support access | 7 |

**These files were run, not only written.** They were applied to a real PostgreSQL 17 and checked for tenant isolation and for race conditions (§3.8). They also apply to Supabase's own PostgreSQL 17 image, run locally without superuser rights. They have not been run on a Supabase cloud project.

## 3.1 ER diagram: tenancy, people and platform

```mermaid
erDiagram
    restaurants ||--o{ tax_registrations : "is registered under"
    restaurants ||--o{ branches : has
    tax_registrations ||--o{ branches : covers
    restaurants ||--o{ roles : defines
    roles ||--o{ role_permissions : grants
    permissions ||--o{ role_permissions : "granted by"
    roles ||--o{ staff_members : "assigned to"
    users |o--o{ staff_members : "logs in as"
    staff_members ||--o{ staff_branches : "works at"
    branches ||--o{ staff_branches : employs
    branches ||--o{ devices : has
    staff_members ||--o{ staff_sessions : opens
    devices |o--o{ staff_sessions : "used for"
    plans ||--o{ plan_entitlements : includes
    plans ||--o{ subscriptions : "sold as"
    restaurants ||--o{ subscriptions : holds
    subscriptions ||--o{ subscription_payments : "paid by"
    restaurants ||--o{ support_tickets : raises
    support_tickets ||--o{ support_messages : contains
    users |o--o| platform_admins : "may be"
    platform_admins |o--o{ support_access_grants : "receives"
    staff_members ||--o{ support_access_grants : gives
    branches ||--o{ domain_events : logs
    restaurants ||--o{ audit_logs : records
```

## 3.2 ER diagram: menu, tables and orders

```mermaid
erDiagram
    tax_groups ||--o{ tax_rates : "dated rates"
    tax_groups |o--o{ menu_categories : "default for"
    menu_categories ||--o{ menu_items : contains
    menu_items ||--|{ item_variants : "priced as"
    menu_items ||--o{ menu_item_modifier_groups : offers
    modifier_groups ||--o{ menu_item_modifier_groups : "used by"
    modifier_groups ||--o{ modifier_options : lists
    menu_items ||--o{ branch_menu_items : "differs per branch"
    kitchen_stations |o--o{ branch_menu_items : cooks
    floor_areas |o--o{ dining_tables : groups
    dining_tables ||--o{ qr_codes : "identified by"
    dining_tables ||--o{ table_session_tables : "occupied through"
    table_sessions ||--|{ table_session_tables : occupies
    table_sessions |o--o{ table_sessions : "merged into"
    qr_codes ||--o{ guest_sessions : "scanned as"
    table_sessions |o--o{ guest_sessions : "joined by"
    table_sessions ||--o{ service_requests : "asks for help"
    table_sessions |o--o{ orders : collects
    guest_sessions |o--o{ orders : "places, QR"
    staff_members |o--o{ orders : "places, waiter"
    orders ||--|{ order_items : contains
    item_variants ||--o{ order_items : "copied into"
    order_items ||--o{ order_item_modifiers : "customised by"
    order_items ||--o{ order_item_cancellations : "reduced by"
    orders ||--o{ kitchen_tickets : "split by station"
    kitchen_stations ||--o{ kitchen_tickets : receives
    kitchen_tickets |o--o{ order_items : lists
    printers ||--o{ print_jobs : prints
```

## 3.3 ER diagram: billing and payments

```mermaid
erDiagram
    table_sessions |o--o{ bills : "settled by"
    invoice_series |o--o{ bills : numbers
    tax_registrations ||--o{ invoice_series : owns
    devices |o--o{ invoice_series : "exclusive to"
    bills ||--o{ bill_items : lists
    order_items ||--o{ bill_items : "billed in"
    bills ||--o{ bill_taxes : "taxed by"
    bills ||--o{ bill_discounts : "reduced by"
    discounts |o--o{ bill_discounts : "applied as"
    customers |o--o{ bills : "named on"
    bills |o--o| bills : replaces
    bills ||--o{ payments : "paid by"
    payment_accounts |o--o{ payments : verifies
    payment_accounts ||--o{ payment_webhook_events : receives
    cash_shifts |o--o{ payments : "counts cash of"
    cash_shifts ||--o{ cash_movements : "petty cash"
    bills ||--o{ credit_notes : "corrected by"
    credit_notes ||--o{ credit_note_items : lists
    payments ||--o{ refunds : "returned by"
    credit_notes |o--o{ refunds : justifies
    table_sessions ||--o{ feedback : "rated in"
```

## 3.4 The relationships that matter most

- **Restaurant → branch → table.** The restaurant is the tenant and owns the menu, staff and customers. The branch owns tables, stations, devices and sales. Every restaurant starts with one branch, and multi-branch later needs no data move.
- **Table ≠ table session.** A table is furniture. A session is one party's visit. Orders and bills belong to the visit, so moving to another table changes one row and no orders.
- **Session ↔ tables is many-to-many** (`table_session_tables`). Merging adds a row. Transfer closes one row and adds another, which also keeps the history.
- **QR code → table, guest → visit.** The printed code identifies the table forever. The guest's browser is tied to the visit and stops working when the visit ends.
- **Order → items → tickets.** One submission is one order. Its items are grouped into one ticket per kitchen station, when the order is confirmed: a guest's order that waits for a waiter reaches no kitchen. A dish goes to its station in that branch, or to the default station. Tickets are numbered per branch and business day.
- **Status lives on the dish.** `order_items.prep_status` moves from new to served; a ticket's status is its slowest dish that is not cancelled, kept in step in the same transaction. The last tap is stored on the ticket (`undo`) for 60 seconds.
- **A print job is printed once, as far as anyone can tell.** Jobs are unique per printer, kind, ticket and copy. A job handed to an agent is `sent`; only that agent's answer makes it `printed` or `failed`. A job that stays `sent` for 60 seconds without an answer goes out again, marked DUPLICATE, as does every copy after the first.
- **Order item → bill item** is where splitting happens. Two Naans ordered together can sit on two different bills.
- **Bill → payments** is one-to-many, which gives partial and mixed payments without any extra structure.
- **What a bill asks for is computed, never stored.** Credited is the sum of its credit notes. Paid is its succeeded payments, without excess ones, less their refunds. Due is total − credited − paid when positive; when negative, it is a refund owed to the guest. A trigger refuses a payment that would take paid past total − credited (0010).
- **A credit note never changes the bill.** It has its own number in the series `C1/…`, lists the dishes given back with their share of tax and discount, and is computed from the running total of earlier notes, so all notes of a bill add up to the bill exactly. Only the last note carries the rest of the round-off.
- **Reports add up the bills themselves.** Nothing a report shows is stored twice, so it cannot drift. `daily_branch_summary` keeps one row per branch and closed business day for what looks back over many days (the dashboard's 30 days) and for the platform, which may not read bills. A day is rebuilt from scratch, never edited: the worker rebuilds the last 7 closed days every hour, and a test checks that a summary equals that day's report. Older days stay as built; the only later change to an old day is voiding an unpaid bill, which the summary then misses.
- **Feedback is one rating per phone and visit**, given after the visit has closed.
- **Super Admin learns what it needs through functions, not tables.** The role `app_platform` still cannot read orders, bills or customers. `app.onboarding()` gives counts and dates (dishes, tables, staff, devices, first order, first bill) and the owner's contact. `app.support_view()` shows a restaurant's recent history only while the owner's grant is open, and writes each look into that restaurant's audit log. Super Admin reads back only the audit entries it wrote itself.
- **Reminders are rows, queued once.** `app.queue_reminders()` writes one row per owner, plan period and step (7, 3 and 1 days before the end); a unique key makes running it again harmless. A plan renewed in the meantime is skipped when sending. A row without `sent_at` has not left: it shows on Super Admin's Today.
- **Each gateway payment is recorded once.** `provider_payment_id` is unique per account. Money that arrives late, twice or for the wrong amount is kept as a payment with `is_excess`, never lost and never counted towards the bill.
- **Roles belong to a restaurant** but are copied from five defaults, so one restaurant can later adjust its cashier role without affecting others.

## 3.5 Multi-tenant isolation: four independent layers

Any one of these can fail through a bug, and Restaurant B's data still stays safe.

| Layer | What it does | What it catches |
|---|---|---|
| 1. API | Takes the restaurant from the verified session, never from the URL or body | Guessing IDs |
| 2. Row Level Security | Every tenant table compares `restaurant_id` with the transaction's tenant | A developer forgetting a `WHERE` |
| 3. Composite foreign keys | Children reference `(restaurant_id, id)` | Restaurant A's order pointing at B's table. **RLS does not catch this**, because foreign-key checks bypass it |
| 4. Database roles and grants | The API's role cannot bypass RLS, own tables, delete records or edit its own subscription; Super Admin's role has no rights on orders or customers | A compromised or buggy module |

How every request runs:

```sql
begin;
select set_config('app.restaurant_id', '<from the session>', true);  -- true = this transaction only
-- ...queries...
commit;
```

If the setting is missing, the tenant is `NULL` and every query returns nothing. The failure mode is an empty screen, not a leak.

**Four traps to keep out of the codebase:**

1. `set_config(..., false)` would leave the tenant on a pooled connection for the next restaurant's request. Only one helper function may open transactions.
2. Views skip RLS unless created `with (security_invoker = true)`.
3. The table owner skips RLS. The application must never connect as `postgres` or with Supabase's service key.
4. `SECURITY DEFINER` functions skip RLS on purpose. There are twelve, each with a pinned `search_path`. Most turn a secret or a verified login into a tenant. The others record a verified login, start a trial, end a person's sessions and run the daily maintenance.

A CI test lists all tables and fails if one lacks RLS or uses a single-column key to a tenant table.

## 3.6 Rules the database enforces by itself

| Rule | Mechanism |
|---|---|
| One live session per table | Partial unique index `one_live_session_per_table` |
| One active QR code per table | Partial unique index |
| A repeated submission makes one order | `UNIQUE (restaurant_id, client_request_id)` |
| A dish is never billed twice | Trigger that locks the order item and sums its bills |
| An issued bill never changes | Trigger; only voiding is allowed |
| A paid bill cannot be voided | Trigger; a credit note is required |
| A bill never collects more than its total | Trigger that locks the bill and sums payments |
| A payment needs verification by staff or the gateway | Check constraint |
| One gateway payment counts once | Unique key on the gateway's payment ID |
| Refunds never exceed the payment | Trigger |
| Invoice numbers have no gaps | Counter row locked inside the billing transaction |
| Tax periods never overlap | Exclusion constraint |
| Composition and unregistered sellers never show tax | Check constraint on the document type |
| Audit entries cannot be edited or deleted | No such grants exist |

**Why put rules in the database when the API checks them too?** Two cashiers pressing a button at the same moment each pass the API's check. Only a lock or constraint sees both.

One honest limit: composite keys guarantee the same *restaurant*, not the same *branch*. Branch consistency is checked in the API. Before multi-branch ships, decide whether to extend the keys.

## 3.7 Design choices worth knowing

- **Running bill is computed, not stored.** A view adds up the confirmed items. A stored total eventually disagrees with the orders.
- **Orders and bills copy names, prices and rates.** Tomorrow's menu edit must not change yesterday's invoice.
- **Nothing important is deleted.** Menu items and tables get `deleted_at`. Orders are cancelled, bills voided.
- **Order items have a price copy and a link.** The copy is for the bill, the link is for bestseller reports.
- **`business_date` is stored** on orders, bills and payments. Computing it in every report invites mistakes. The invoice's financial year uses the real calendar date instead.
- **Events are thin and short-lived.** They say what changed, and are deleted after 48 hours. The tables are the truth.
- **Growth.** A branch with 200 orders a day makes roughly 250,000 order items a year. At 1,000 branches, partition `order_items`, `audit_logs` and `domain_events` by month. Until then partitioning is only extra work.

## 3.8 What was checked

A test script ran the migrations, then acted as the real `app_api` role over parallel connections:

| Check | Result |
|---|---|
| Restaurant A reads, updates, inserts or links to B's data | Blocked in every case |
| No tenant set | No rows |
| Super Admin role reads orders | Permission denied |
| Four guests submit the first order at the same moment | 1 session, 4 orders, numbers 1–4 |
| The same submission sent five times at once | 1 order |
| Two tills bill the same dish at once | One succeeds, one gets `ITEM_ALREADY_BILLED` |
| Two tills take full payment at once | One succeeds, one gets `BILL_OVERPAID` |
| Two full refunds at once | One succeeds |
| Failure halfway through billing | Invoice number reused, no gap |
| Edit an issued bill, its lines or a received payment | Refused |

Added in Phase 1: 600 interleaved transactions of two restaurants through Supabase's pooler in transaction mode, with no leak. `LISTEN` works on a direct connection.

Not yet tested: load, table merges, and gateway webhooks. The concurrency cases become permanent automated tests in Phases 3 and 6.
