# 4. API, Authentication and Security (Deliverables 6 and 7)

## 4.1 Conventions

- Base URL `https://api.<your-domain>/v1`. JSON only. Times are UTC ISO 8601. Money is an integer in paise.
- The restaurant is never in the URL. It comes from the session.
- Every request that changes data needs an `Idempotency-Key` header (a UUID). Repeating the key returns the first answer; reusing it with a different body returns `422`. Order submission uses `client_request_id` for this.
- Lists use a cursor: `?limit=50&after=<cursor>`.
- Request and response shapes are Zod schemas in a shared package, so the web apps and the API cannot drift apart. The OpenAPI document is generated from them.

Errors always look like this, and the interface acts on `code`, never on the message:

```json
{
  "error": {
    "code": "ITEM_UNAVAILABLE",
    "message": "Veg Biryani just sold out.",
    "details": { "menu_item_ids": ["0193f0a1-..."] },
    "request_id": "req_8fk2"
  }
}
```

| Status | Meaning | Client reaction |
|---|---|---|
| 400 | Malformed | Bug: report it |
| 401 / 403 | Not signed in / not allowed | Login, or offer a manager PIN (`APPROVAL_REQUIRED`). A wrong approving PIN is `403 WRONG_PIN`, never 401, so the till does not think it was signed out |
| 404 | Missing, or another restaurant's | Same answer for both, so nothing leaks |
| 409 | The world changed (`PRICE_CHANGED`, `SESSION_CLOSED`, `BILL_OVERPAID`) | Refresh and ask |
| 422 | Valid but refused by a rule | Show the message |
| 429 | Too many requests | Wait for `Retry-After` |
| 5xx or no answer | Unknown outcome | **Retry with the same key** |

## 4.2 Endpoints

### Login and devices

| Method | Path | Access |
|---|---|---|
| POST | `/auth/signup` | Public; sends 6 digits by email |
| POST | `/auth/signup/verify` | Public; checks the digits, then creates restaurant, branch, roles and trial. Invited people join their restaurant instead |
| POST | `/auth/restaurants` | Public, with password; for an account that has no restaurant yet |
| POST | `/auth/login` | Public; email and password, then a second factor if enabled |
| POST | `/auth/password-reset` · `/auth/password-reset/confirm` | Public; 6 digits by email. Signs out all other sessions |
| POST | `/auth/mfa/enrol` · `/auth/mfa/confirm` · `/auth/mfa/disable` | Public, with password; authenticator app |
| POST | `/auth/logout` | Any session |
| GET | `/auth/me` | Any session; user, role, permissions, plan features |
| POST | `/devices/enrolment-codes` | `settings.manage`; 8 characters, valid 10 minutes |
| POST | `/devices/enrol` | Public, with the code |
| GET | `/devices` · DELETE `/devices/{id}` | `settings.manage` |
| GET | `/device` | Enrolled device; names for the PIN screen |
| POST | `/device/pin-login` | Enrolled device |
| GET | `/branches/{id}/approvers` | Any staff; who may approve a given permission here, for the PIN prompt |

### Restaurant setup

| Method | Path | Permission |
|---|---|---|
| GET, PATCH | `/restaurant` | `settings.manage` to change |
| GET, POST, PATCH | `/branches`, `/branches/{id}` | `settings.manage` |
| GET | `/branches/{id}/qr-ordering` | Any staff; whether guests can order now, and why not. With `tables.manage` also every code |
| PUT | `/branches/{id}/qr-ordering` | `tables.manage`; on, off, pause, who accepts, value cap |
| GET, PUT | `/tax-registrations[/{id}]` | `settings.manage` |
| GET, POST, PATCH | `/tax-groups[/{id}]` | `settings.manage`; reading needs `menu.manage` |
| POST | `/tax-groups/{id}/rates` | `settings.manage`; a new dated rate, from tomorrow at the earliest |
| DELETE | `/tax-groups/{id}/latest-rate` | `settings.manage`; only a planned rate, or one entered in the last 24 hours |
| GET, POST, PATCH | `/staff`, `/staff/{id}` | `staff.manage` |
| PUT | `/staff/{id}/pin` | Own PIN, or `staff.manage` |
| GET, PUT | `/roles/{id}/permissions` | `staff.manage` |
| GET | `/audit-logs` | `reports.view` |
| GET · PUT | `/setup?branch_id=` · `/setup` | `settings.manage`; the setup checklist, each step worked out from the data (menu, tables, staff with a PIN, a device, UPI, first order and bill). PUT stores only what the data cannot show: "no GST", "backup internet", "stop showing the reminder" |
| GET | `/export` | `settings.manage`, owner only in practice; a ZIP of one UTF-8 CSV per table of the restaurant with a README. PIN hashes, tokens and encrypted keys are left out; cells that start like a formula are quoted. Audited as `data.exported` |

### Menu

| Method | Path | Permission |
|---|---|---|
| GET | `/menu?branch_id=` | Any staff; whole menu in one answer, with an `ETag` |
| POST, PUT, DELETE | `/menu/categories[/{id}]`, `/menu/items[/{id}]`, `/menu/modifier-groups[/{id}]` | `menu.manage`; dishes and choices send their `version`, and an outdated one gets 409 `CHANGED_MEANWHILE` |
| PUT | `/menu/categories/{id}/station` | `menu.manage`; where its dishes are cooked |
| PUT | `/menu/sort-order` | `menu.manage` |
| POST | `/menu/images` | `menu.manage`; the picture itself as body, returns its path for the dish |
| POST | `/menu/import` | `menu.manage`; all dishes or none. The browser reads the spreadsheet and shows a preview |
| PUT | `/branches/{id}/menu-items/{itemId}/availability` | `menu.availability` |

### Tables and QR

| Method | Path | Permission |
|---|---|---|
| GET | `/branches/{id}/floor` | Any staff; all tables, status, totals, guests, calls and how long they have sat |
| POST, PATCH, DELETE | `/tables[/{id}]`, `/areas[/{id}]` | `tables.manage` |
| PUT | `/tables/{id}/manual-status` | `tables.operate` |
| POST | `/tables/{id}/sessions` | `tables.operate`; seat a party |
| PATCH | `/sessions/{id}` | `tables.operate`; number of guests |
| GET | `/sessions/{id}` | Any staff; its orders. Total, guests and requests are part of the floor |
| POST | `/sessions/{id}/transfer` | `tables.operate` |
| POST | `/sessions/{id}/merge` | `tables.operate`; a free table joins the party, an occupied one merges into it |
| POST | `/sessions/{id}/release` | `tables.operate`; frees one of several tables |
| POST | `/sessions/{id}/close` | `tables.operate`; refused while orders wait for an answer. From Phase 6 also while money is due, unless a manager marks it unpaid with a reason |
| POST | `/tables/{id}/qr-code/rotate` | `tables.manage` |
| POST | `/service-requests/{id}/resolve` | `tables.operate` |

### Orders and kitchen

| Method | Path | Permission |
|---|---|---|
| POST | `/orders` | `orders.create` |
| GET | `/branches/{id}/orders` | Any staff; waiting orders and calls |
| GET | `/branches/{id}/orders/history?date=&before=` | Any staff for today; another day needs `reports.view`. Pages of 30 |
| GET | `/branches/{id}/popular-dishes` | Any staff; the 12 most ordered in 14 days, for the waiter's first screen |
| GET | `/orders?status=&date=&table=` | Any staff |
| GET | `/orders/{id}` | Any staff |
| POST | `/orders/approve` | `orders.approve`; the ids that were on the screen, so one that arrived a moment ago is not accepted unseen |
| POST | `/orders/{id}/reject` | `orders.approve`; with a reason, which the guest sees |
| POST | `/orders/{id}/cancel` | `orders.cancel_new` while nothing is started and it is under 5 minutes old; otherwise approval for `orders.cancel_any` |
| POST | `/order-items/{id}/cancel` | Same; quantity and reason |
| GET | `/kitchen/tickets?branch_id=&station_id=` | Any staff; new, started and ready tickets, oldest first |
| POST | `/kitchen/tickets/{id}/advance` | `kitchen.update`; to `preparing` or `ready`, all dishes or `item_ids`. Dishes already further stay |
| POST | `/kitchen/tickets/{id}/serve` | `orders.serve`; all ready dishes or `item_ids` |
| POST | `/kitchen/tickets/{id}/undo` | The permission of the step taken back; within 60 seconds, else `UNDO_EXPIRED` |
| POST | `/kitchen/tickets/{id}/print` | `kitchen.update`; a copy, marked DUPLICATE. `NO_PRINTER` without one |
| POST | `/kitchen/order-items/{id}/cannot-make` | `kitchen.update`; cancels the dish ("The dish has run out"); `sold_out: true` also marks it sold out for today, with `menu.availability` |
| PUT | `/branches/{id}/kitchen` | `settings.manage`; `one_tap` |
| GET | `/kitchen/stations?branch_id=` | Any staff |
| POST, PATCH | `/kitchen/stations[/{id}]` | `settings.manage` |
| GET | `/printers?branch_id=` | Any staff; printers with waiting and failed jobs, and the print agents with their last visit |
| POST, PATCH | `/printers[/{id}]` | `settings.manage`. Removing a printer fails its waiting jobs |
| POST | `/printers/{id}/test` | `settings.manage`; a test page |
| POST | `/printers/{id}/retry` | Any staff; failed jobs of that printer are queued again |

More food for a table is a **new order**, never an edit. The kitchen then gets a new ticket instead of a silent change to one it is already cooking.

### Billing and payments

| Method | Path | Permission |
|---|---|---|
| POST | `/sessions/{id}/bill-preview` | `bills.create`; exact totals, nothing saved |
| POST | `/sessions/{id}/bills` | `bills.create`; issues one or several (split by item) |
| GET | `/bills?branch_id=&date=` or `&number=` · `/bills/{id}` | `bills.create`; a number of digits only finds `…/000042` in any series; at most 300, newest first |
| POST | `/bills/{id}/void` | `bills.void`; optional `reissue` |
| POST | `/bills/{id}/print` | `bills.create` |
| GET | `/bills/{id}/pdf` | `bills.create` |
| POST | `/bills/{id}/share` | `bills.create`; returns the receipt link and WhatsApp text |
| POST | `/bills/{id}/payments` | `payments.record` |
| POST | `/bills/{id}/payment-qr` | `payments.record`; gateway QR for the amount, closing earlier open QRs of the bill |
| POST | `/payments/{id}/check` | `payments.record`; asks the gateway now |
| POST | `/bills/{id}/credit-preview` | `payments.record`; what giving these dishes back credits, nothing saved |
| POST | `/bills/{id}/credit-notes` | `payments.record` with a `payments.refund` PIN, unless the cashier holds it; dishes back, optionally the money from one payment |
| POST | `/payments/{id}/refunds` | Same; money a credit note left owed, or a payment that came twice |
| GET · POST · DELETE | `/payment-accounts` · `/payment-accounts/{id}` | `settings.manage`; connect a gateway; secrets stored encrypted, never returned |
| GET | `/payment-gateway` | Any staff; which gateway the till may offer, if any |
| POST | `/shifts` · `/shifts/{id}/movements` · `/shifts/{id}/close` | `shifts.operate` |
| GET | `/shifts/current` · `/branches/{id}/shifts` | `shifts.operate`; past shifts need `reports.view` |
| GET | `/public/receipts/{token}` · `…/pdf` | Public; the guest page `/r/{token}` reads it. Unguessable token; gone once the bill is voided |
| POST | `/webhooks/payments/{path_token}` | Gateway, signature required |
| POST | `/dev/fake-gateway/{qr}/pay` | Outside production only: the test gateway's guest pays |

### Guest (QR)

| Method | Path | Notes |
|---|---|---|
| POST | `/public/qr/{token}/join` | Sets the guest cookie and answers with the menu and the table, so the first screen needs one request |
| GET | `/public/menu` | Refreshed every minute while the page is visible. Answers "unchanged" without a body |
| GET | `/public/session` | This visit's orders, statuses and running total |
| POST | `/public/orders` | Place an order |
| POST | `/public/service-requests` | Call waiter, request bill |
| POST | `/public/feedback` | Once the visit has closed (`VISIT_NOT_OVER`); once per phone (`FEEDBACK_GIVEN`) |
| GET | `/public/events` | Live updates for this visit only |

### Live updates, reports, platform

| Method | Path | Access |
|---|---|---|
| GET | `/branches/{id}/events` | Staff; event stream |
| GET | `/branches/{id}/changes?after={seq}` | Staff; catch-up after a break |
| POST | `/device/heartbeat` | Enrolled device, every 20 seconds. Answers how many orders and calls wait, so a locked till still rings |
| GET | `/print-agent/jobs?wait=` · POST `/print-agent/jobs/{id}/result` | Print agent only (`NOT_A_PRINT_AGENT`). Holds the request up to `wait` seconds (at most 30) until a job arrives. A print agent's key opens nothing else: no PIN sign-in on it (`NOT_A_STAFF_DEVICE`) |
| GET | `/dashboard?branch_id=` | `dashboard.view`; today live against the same weekday last week at the same time, the 30 days before from the summaries |
| GET | `/reports/{sales,items,hours,tables,staff,payments,discounts,sources,gst,leakage,feedback}` | `reports.view`; `?branch_id=&from=&to=&format=csv`, business days, at most 366. GST goes by the date on the document instead: a bill issued at 01:30 belongs to the previous business day but to the new calendar day, month and financial year. A CSV is UTF-8 with a byte order mark, money in rupees, and cells that start like a formula are quoted |
| GET | `/subscription` | `subscription.manage`; the plan, what it includes, payments and reminders sent |
| GET · POST | `/support/tickets` · GET `/support/tickets/{id}` · POST `…/messages` · PUT `…/status` | `reports.view` (owner and manager). A message from the restaurant reopens the ticket; one from support makes it wait on the restaurant |
| GET · POST | `/support/access` · DELETE `/support/access/{id}` | `settings.manage`; lets support look for 1 to 24 hours, one grant at a time (`ACCESS_ALREADY_GIVEN`), audited |
| GET | `/platform/today` | Platform admin: questions waiting, plans ending within 7 days, overdue, ended, joined this week, stuck in setup, reminders not sent |
| GET | `/platform/restaurants?search=&filter=` · GET `/platform/restaurants/{id}` | Profile: owner, setup steps, 30 days of use, payments, tickets, access, reminders. No sales |
| POST | `/platform/restaurants/{id}/payments` | Platform owner: a renewal paid outside the app. Runs on from the old end or today; the same reference twice is refused (`PAYMENT_RECORDED`); audited in the restaurant's history |
| PUT | `/platform/restaurants/{id}/subscription` · `/status` | Platform owner: change plan or status, suspend, with a reason the owner sees |
| GET | `/platform/plan-versions` · POST `/platform/plans/{key}/versions` | A price change is a new version; entitlements carry over unless changed. Restaurants keep the version they are on |
| GET · POST · PUT | `/platform/tickets[/{id}[/messages,/status]]` | Platform admin, both levels |
| GET | `/platform/restaurants/{id}/support-view` | Only while the owner's grant is open (`NO_SUPPORT_ACCESS`); each look is audited |
| GET | `/platform/analytics` · `/platform/audit` | Monthly revenue, plans, sign-ups, trials that paid, use per day, money collected; everything Super Admin changed |

**Plan limits** are checked by the API, and the app hides what the plan lacks. The kitchen screen (`kitchen_display`), gateway UPI (`gateway_payments`) and reports other than Sales and GST (`all_reports`) need Professional or higher: `403 PLAN_FEATURE`. When a plan has ended the paid features answer `403 PLAN_ENDED`, but billing, the reports and the data stay. Tickets still print, and a waiter can still mark dishes served.

## 4.3 Examples

### Guest places an order

```http
POST /v1/public/orders
Cookie: guest=...
```
```json
{
  "client_request_id": "0193f0c2-7a0f-4b12-8e21-6d1c9f3a5b70",
  "items": [
    {
      "variant_id": "0193e001-...",
      "quantity": 1,
      "option_ids": ["0193e002-..."],
      "instructions": "Less spicy"
    }
  ],
  "expected_total_paise": 28000,
  "confirm_repeat": false
}
```
`200 OK`. A retry with the same key gets the first order again:
```json
{
  "order_id": "0193f0c2-...",
  "visit": {
    "table": "3",
    "status": "open",
    "total_paise": 0,
    "orders": [{ "order_no": 47, "status": "pending_approval", "total_paise": 28000, "mine": true, "items": [] }]
  }
}
```

The client never sends a price that is used. `expected_total_paise` only detects that the menu changed while the guest was choosing.

| Error | When |
|---|---|
| 409 `PRICE_CHANGED` | New total is in `details`; the guest confirms |
| 409 `ITEM_UNAVAILABLE` | Names the dishes; the rest of the cart stays |
| 409 `CHOICES_CHANGED` | A choice was removed or became required; the dish must be added again |
| 409 `POSSIBLE_REPEAT` | Same cart from this phone within 60 seconds; resend with `confirm_repeat: true` |
| 409 `SESSION_CLOSED` | The visit ended; scan again |
| 409 `BILL_IN_PROGRESS` | Bill printed; ask staff |
| 409 `ORDERING_CLOSED` | Turned off, paused, not in the plan, or no till or waiter phone was connected in the last 60 seconds |
| 429 `TOO_MANY_ORDERS` | More than 5 orders from a phone or 20 from a table in 10 minutes |

### Issue a bill with a discount

```http
POST /v1/sessions/0193f0b0-.../bills
Idempotency-Key: 0193f0d1-...
```
```json
{
  "mode": "single",
  "discount": { "kind": "percent", "value": 1000, "reason": "Regular guest" },
  "approval": { "staff_id": "0193e2aa-...", "pin": "5937" },
  "expected_total_paise": 86900
}
```
`201 Created`
```json
{
  "bills": [{
    "id": "0193f0d1-...",
    "doc_type": "tax_invoice",
    "doc_number": "A1/2627/000042",
    "items_paise": 92000,
    "discount_paise": 9200,
    "taxable_paise": 82800,
    "taxes": [
      { "component": "cgst", "rate_bps": 250, "amount_paise": 2070 },
      { "component": "sgst", "rate_bps": 250, "amount_paise": 2070 }
    ],
    "round_off_paise": -40,
    "total_paise": 86900,
    "due_paise": 86900
  }]
}
```
The cashier's own limit is 5%. Without `approval` this returns `403 APPROVAL_REQUIRED` and the screen asks for a manager's PIN.

### Part cash, part UPI

```json
POST /v1/bills/0193f0d1-.../payments
{ "id": "0193f0d5-...", "method": "cash", "amount_paise": 50000, "cash_tendered_paise": 50000 }

201 { "payment": { "status": "succeeded", "verification": "staff" }, "bill": { "due_paise": 36900 } }

POST /v1/bills/0193f0d1-.../payment-qr
{ "amount_paise": 36900 }

201 { "payment_id": "0193f0d6-...", "upi": "upi://pay?...&am=369.00...", "amount_paise": 36900, "expires_at": "..." }
```
The second payment becomes `succeeded` only when the gateway confirms it.

## 4.4 Authentication

There are four kinds of visitor, each with its own door.

| Who | How they prove it | Session length |
|---|---|---|
| Owner, manager | Email and password through Supabase Auth, optional second factor | 30 days idle; asked again for refunds and settings |
| Floor staff | Enrolled device, their name, then a 4–6 digit PIN | Until the shift ends; screen locks after 2 idle minutes |
| Guest | Scanned QR | 6 hours or until the visit closes |
| Platform admin | Separate site, password and mandatory second factor | 8 hours |

```mermaid
sequenceDiagram
    participant O as Owner
    participant D as Waiter phone
    participant A as API
    O->>A: Create enrolment code
    A-->>O: K7QM-2XPA, 10 minutes
    D->>A: Enrol with the code
    A-->>D: Device secret in an HttpOnly cookie
    Note over D: Once per device
    D->>A: Name and PIN
    A->>A: Check device, lockout and PIN hash
    A-->>D: Staff session tied to this device
```

- **Why PINs are acceptable.** A 4-digit PIN alone is weak. Here it works only on a phone the owner enrolled, locks after 5 wrong tries, and can be revoked with the device.
- **Why our own sessions after a Supabase login.** The API checks the password with Supabase, then issues one session type for everybody. Revoking staff takes effect on the next request; a signed token would stay valid until it expires.
- Session tokens are random, stored only as hashes, and sent in `HttpOnly`, `Secure`, `SameSite=Lax` cookies. The API also checks the `Origin` header, which blocks cross-site requests.

## 4.5 Authorisation

Four questions, in this order, on every request:

1. **Who?** Session to staff member, restaurant and device.
2. **Plan?** Does the subscription include this feature?
3. **Role?** Does the role have this permission, at this branch?
4. **Rule?** Is this amount or state allowed? (Discount limit, item already cooking.)

Each route declares its permission, and a route without one fails the build.

| | Owner | Manager | Cashier | Waiter | Kitchen |
|---|:-:|:-:|:-:|:-:|:-:|
| Create orders, operate tables | ● | ● | ● | ● | |
| Accept or reject QR orders | ● | ● | ● | ● | |
| Cancel before cooking starts | ● | ● | ● | ● | |
| Cancel after cooking starts | ● | ● | PIN | PIN | |
| Update kitchen status | ● | ● | | | ● |
| Mark served | ● | ● | ● | ● | |
| Mark sold out | ● | ● | ● | | ● |
| Issue bills, take payments | ● | ● | ● | | |
| Discount limit | 100% | 20% | 5% | 0 | |
| Void a bill, refund | ● | ● | PIN | | |
| Edit menu and tables | ● | ● | | | |
| Reports, staff | ● | ● | | | |
| Tax, payment, device settings | ● | | | | |
| Subscription | ● | | | | |

**PIN** means it works once a manager or owner enters theirs. The approval travels in the request it approves (`approval: {staff_id, pin}`), on a device the restaurant enrolled, so it can only ever approve that one action with that amount; there is no token to reuse. It is checked in its own transaction first, so five wrong tries lock that manager's PIN for 5 minutes even though the action fails. The audit entry stores both names. The PIN is left out of the idempotency check, so a retry with the same key still matches.

One extra rule: a manager cannot give anyone a role with more rights than their own.

## 4.6 Threats and answers

| Threat | Answer |
|---|---|
| Restaurant A reads B's data | Four layers, [03 §3.5](03-database.md) |
| Orders from a photographed QR | Approval of the first order, value cap, limits, code rotation |
| Guessing QR codes | 128 random bits; per-address limits on failed scans |
| Price changed in the browser | The server prices everything |
| Cashier discounts and keeps the difference | Limits, manager PIN, reason, leakage report |
| Cashier prints a bill, takes cash, voids it | Paid bills cannot be voided; voids after printing are reported by name |
| Cook or waiter gives food away | Cancelled dishes recorded with their cooking stage |
| Fake "payment successful" screenshot | Gateway confirmation, or staff check their own bank app or soundbox |
| Forged webhook | Signature checked on the raw body, unguessable path, then the payment is fetched from the gateway and compared |
| The same webhook twice | Unique event ID and unique payment ID |
| Script in a dish name or note | React escapes output; strict content policy; printers get control characters stripped |
| Malicious image upload | Type and size checked, re-encoded by the API, served from a separate domain |
| Stolen waiter phone | Revoke the device in settings |
| Leaked database backup | Gateway secrets encrypted with a key held outside the database |
| Your support staff browsing | No grants by default; owner permits it for up to 24 hours; audited |

**Rate limits** (starting values): QR join 60 per minute per address, because one restaurant's Wi-Fi shares an address. Guest orders 5 per 10 minutes per phone and 20 per 10 minutes per table. PIN 5 tries then 5 minutes locked. Login 10 per hour per account.

## 4.7 Payments

**Two ways to take UPI, and restaurants choose:**

| | Direct UPI QR | Gateway QR |
|---|---|---|
| Money goes to | The restaurant's bank at once | Gateway, then settled |
| Who confirms | Staff, seeing it on their phone or soundbox | The gateway, automatically |
| Cost | UPI rules only | [Around 2% plus GST](https://www.xpay.sh/saas-pricing/razorpay/) at list price |
| Stored as | `verification = staff` | `verification = gateway` |

Most small restaurants will refuse a 2% fee on UPI, so the direct QR with the amount already filled in is the default. Reports separate the two, because staff-confirmed money deserves a check against the bank statement.

UPI rules also changed recently. [Press reports](https://www.ciol.com/news/upi-mdr-starts-october-15-what-the-04-fee-changes-12621613) describe a 0.4% merchant fee on some payments above ₹2,000 from 15 October 2026, which merchants may not pass on to the guest. Keep every fee configurable, and confirm with NPCI or the restaurant's bank.

**Gateway flow:**

```mermaid
sequenceDiagram
    participant C as Cashier
    participant A as API
    participant G as Gateway
    participant W as Worker
    C->>A: QR for ₹369
    A->>A: Save payment as initiated
    A->>G: Create single-use QR, fixed amount
    G-->>A: QR id
    A->>A: Mark pending, save the id
    A-->>C: Show the QR
    Note over G: Guest pays
    G->>A: Signed webhook
    A->>A: Check signature, store raw event
    A-->>G: 200 at once
    W->>G: Fetch the payment
    W->>A: Amount and id match, mark succeeded
    A-->>C: Live update, bill paid
```

| Problem | Handling |
|---|---|
| Webhook never arrives | A job asks the gateway every 30 seconds about QRs older than 30 seconds until they expire; the cashier has "Check now" |
| The same webhook twice, or two checks at once | Events are stored once by their ID; each check holds a lock on its payment; each gateway payment is recorded once by its ID |
| Forged or altered webhook | 401 before anything is stored. Even a genuine webhook only starts a check: the money recorded is what the gateway says was paid |
| Guest pays after cash was taken, or twice | Stored with `is_excess`, shown as money to hand back; the bill stays paid |
| Amount differs | The QR's payment is marked failed and the money stored with `is_excess`; the bill still asks for what is due |
| QR expires unpaid | After 10 minutes it is closed at the gateway and the payment cancelled |

**As built (Phase 6).** Webhooks and checks run in the API process, not the worker: the test gateway keeps its state in memory. Its QR is created inside the request's transaction, so a crash after the gateway call leaves no record of that QR; it expires unpaid after 10 minutes. Gateway refunds are not built: money that came through the gateway is handed back by the gateway's own dashboard. Only a test gateway exists; the Razorpay adapter waits for the test account.

A gateway detail to verify while building: Razorpay's own pages disagree on how long a single-use QR may live (2 hours on one, 45 days on another). Use 10 minutes and close it explicitly.

## 4.8 Reliability and compliance

| Topic | Plan |
|---|---|
| Backups | Supabase daily backups kept 7 days. Point-in-time recovery before the first paying customer. A weekly encrypted copy with a different company |
| Restore test | Every month into a fresh project, timed. An untested backup is a hope |
| Secrets | Host's secret store; separate for test and live; gateway keys encrypted per restaurant; scanning in CI |
| Database access | The app connects as `app_api`; migrations use another login, from CI only |
| Audit | Login failures, role changes, cancellations, discounts, voids, refunds, reprints, settings, support access |
| Personal data | A phone number is optional and asked for only to send a receipt; marketing consent is separate; deletion blanks the customer and keeps the invoice |
| Data protection law | [Commentary on the DPDP Rules](https://www.barandbench.com/view-point/meity-notifies-final-digital-personal-data-protection-rules-2025) puts the main duties at 13 May 2027, including detailed breach reports within 72 hours. The restaurant decides how its guests' data is used and you process it, so your contract must say so. Get a lawyer's review before the paid launch |
| Retention | Bills as long as tax law requires (the CA confirms the period); guest sessions 30 days; events 48 hours |

## 4.9 GST design

| Setting | Regular | Composition | Unregistered |
|---|---|---|---|
| Document | Tax invoice | Bill of supply | Receipt |
| Tax shown | Yes, by component | None, with the required declaration | None |
| Credit note | Yes | Yes | Simple correction |

- **Rates are data.** Most standalone restaurants [currently charge 5% without input credit](https://razorpay.com/learn/gst-on-food-and-restaurants/), and 18% applies at certain hotel premises. Onboarding suggests a template, and the owner confirms it.
- **Numbers** follow [CGST Rule 46](https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/rules/cgst_rules/active/chapter6/rule46_v1.00.html): consecutive, at most 16 characters, unique in the financial year, several series allowed.
- **Calculation order:** line amounts → discount shared across lines in proportion → taxable value per tax group → each component rounded to a paisa → total rounded to a rupee with the difference shown.
- **Worked example:** dishes ₹920.00, less 10% is ₹828.00. CGST 2.5% is ₹20.70 and SGST 2.5% is ₹20.70, making ₹869.40. Rounded off by −₹0.40, the guest pays **₹869**.
- **One function** does this, in a shared package with no database access. The screen preview and the final bill use the same code.
- **Equal split** stays one invoice with several payments. **Split by item** makes several invoices. This avoids a quarter of a Paneer Tikka on a tax document.

**Have a chartered accountant approve** the three document layouts, the rounding, discounts on tax-inclusive prices, alcohol, and the credit-note process before Phase 6 is called complete.
