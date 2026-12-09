# 5. Workflows, Real-Time and Offline (Deliverables 8 to 11)

## 5.1 QR ordering workflow

```mermaid
flowchart TD
    S["Guest scans the code on Table 3"] --> R{"Token active?"}
    R -- no --> X1["This code was replaced. Please ask staff."]
    R -- yes --> Q{"QR ordering on, and<br/>restaurant devices online?"}
    Q -- no --> X2["Menu opens view-only:<br/>please order with our staff"]
    Q -- yes --> J["Guest cookie set. Menu opens for Table 3"]
    J --> C["Choose, customise, review cart"]
    C --> P["Place order"]
    P --> V{"Server checks price,<br/>stock, limits"}
    V -- changed --> C
    V -- fine --> T["Lock the table"]
    T --> D{"Request seen before?"}
    D -- yes --> OLD["Return the first order"]
    D -- no --> L{"Live session on the table?"}
    L -- none --> N["Create the session"]
    L -- open --> A["Join it"]
    L -- billing --> X3["Bill is being prepared. Ask staff."]
    N --> M{"Approval needed?"}
    A --> M
    M -- yes --> W["Pending: staff phones ring"]
    M -- no --> K["Confirmed: kitchen tickets created"]
    W -- accept --> K
    W -- reject --> RJ["Guest sees the reason"]
    K --> ST["Guest follows preparation live"]
```

## 5.2 Order to kitchen to billing

```mermaid
sequenceDiagram
    participant G as Guest
    participant A as API and database
    participant W as Waiter
    participant K as Kitchen
    participant C as Cashier
    G->>A: Place order
    A-->>W: order.placed, sound
    W->>A: Accept
    A-->>K: Tickets per station, screen and paper
    K->>A: Accepted, preparing, ready
    A-->>G: Status
    A-->>W: Table 3 ready at Tandoor
    W->>A: Served
    G->>A: Request bill
    A-->>C: Table 3 wants the bill
    C->>A: Issue bill
    Note over A: Session becomes billing.<br/>QR orders stop.
    C->>A: Payments
    A-->>C: Fully paid
    C->>A: Close table
    Note over A: Session closed. Guest links end.<br/>Table shows cleaning, then available.
```

```mermaid
stateDiagram-v2
    direction LR
    state "Order" as O {
        [*] --> pending_approval
        [*] --> confirmed
        pending_approval --> confirmed
        pending_approval --> rejected
        confirmed --> cancelled
    }
    state "Dish" as D {
        [*] --> new
        new --> accepted
        accepted --> preparing
        preparing --> ready
        ready --> served
    }
    O --> D
```

Your lifecycle (NEW → ACCEPTED → PREPARING → READY → SERVED) lives on the **dish**, not the order, because the coffee is ready before the biryani. A ticket shows its slowest dish. A small kitchen can switch on "one-tap mode", where a ticket goes straight from new to ready.

## 5.3 The Table 3 scenario, step by step

Restaurant A, Table 3, four guests. The numbers are from 8 December 2026.

| Time | Event | What is stored |
|---|---|---|
| 20:00 | All four scan | 4 `guest_sessions`, each with its own secret. No table session yet |
| 20:04:10 | Guest 1 submits Paneer Tikka ₹280 | Table locked. No live session, so S1 is created. Order 47 → S1, `pending_approval` |
| 20:04:10 | Guest 2 submits Veg Biryani ₹260 in the same second | Waits a few milliseconds for the lock, finds S1. Order 48 → S1 |
| 20:04:25 | Waiter taps **Accept** for the table | Orders 47 and 48 confirmed, tickets created |
| 20:05 | Guest 3 submits Cold Coffee ₹140 | Order 49 → S1, confirmed at once; goes to the Bar station |
| 20:06 | Guest 4 submits Dal Makhani ₹240, the network drops, the phone retries | Order 50 → S1. The retry returns order 50 again |
| 21:10 | Cashier issues the bill | 4 orders, ₹920 of items, one invoice |

```text
table_sessions          S1  status=open  opened_via=qr
table_session_tables    S1 → Table 3  released_at=null

orders   id   order_no  session  guest  items
         O1   47        S1       G1     Paneer Tikka   280.00
         O2   48        S1       G2     Veg Biryani    260.00
         O3   49        S1       G3     Cold Coffee    140.00
         O4   50        S1       G4     Dal Makhani    240.00
                                        running total  920.00   (a view, not a stored number)
```

## 5.4 The transaction that makes it safe

```sql
begin;
select set_config('app.restaurant_id', :restaurant, true);

-- 1. One writer per table at a time.
select id from app.dining_tables where id = :table for update;

-- 2. Retry? Return the original.
select * from app.orders where client_request_id = :key;

-- 3. The live session, if any. Refuse when it is 'billing'.
select s.* from app.table_sessions s
join app.table_session_tables t on t.session_id = s.id
where t.table_id = :table and t.released_at is null
for update of s;

-- 4. None? Create it, attach the table. Then link this guest.
-- 5. Check stock, read current prices, compute the total, compare with what the guest saw.
-- 6. order_no := app.next_counter(...); insert the order, items and modifiers.
-- 7. If confirmed: insert the tickets and print jobs (from Phase 5).
-- 8. Always last: select app.emit_event(...);
commit;
```

Locks are always taken in the same order: **table → session → order item → bill → payment → counters → event**. Merging locks both tables, lowest ID first. A fixed order is what prevents deadlocks. If one happens anyway, the API retries the whole transaction, up to 3 times.

## 5.5 Your questions answered

**How does QR identification work?** The code holds `https://qr.<your-domain>/t/` and 22 random characters. The server looks them up and gets the restaurant, branch and table. There is no table number in the address to change.

**When is a table session created?** On the first *order*, not on a scan. Otherwise every curious scan would mark a table occupied. A waiter can also open one when seating guests.

**How are several guests connected to one table?** Each phone has its own guest session pointing to the same table session. They all see the table's orders and total, and each order knows which phone sent it.

**How are duplicates prevented?** In three layers:
1. The button disables on tap.
2. The cart has one request key, saved on the phone. It stays the same through retries and page reloads, and the database accepts it once.
3. The same cart again within 60 seconds with a *new* key asks "Order this again?". Two guests ordering the same dish is normal and is never blocked.

**What about simultaneous orders?** They queue for a few milliseconds on the table's lock. If that code were ever wrong, the unique index still refuses a second live session.

**What happens when the session closes?** Every guest link ends. A phone left open shows its receipt and feedback form. Trying to order returns `SESSION_CLOSED` with "Scan again to start a new order".

**What if someone scans an old QR code?**

| Situation | Result |
|---|---|
| Code was replaced | "This code does not work. Please ask our staff" |
| Table deleted or restaurant suspended | Same, with no details |
| Valid code, earlier party has left | A fresh guest session. Earlier orders are not visible |
| Valid code, photographed, scanned from home | Menu opens. A first order waits for staff, who see an empty table and reject it |

**How secure are the tokens?** They are 128 random bits, so they cannot be guessed. They are not signed tokens, because those are longer (a denser code that scans badly) and need a database lookup anyway to be revoked. The important point: **the QR code says where you are, not that you are there.** Nothing printed on a table can prove presence. That is why approval exists:

| Mode | Behaviour | Use |
|---|---|---|
| `approve_all` | Staff accept every order | First weeks, bars |
| **`approve_first`** (default) | Staff accept the first order of a visit; the rest go straight through | Most restaurants |
| `auto` | Nothing to accept | Food courts, once prepaid ordering exists |

There is one remaining gap in `approve_first`. Someone holding a photo could order onto a table that is occupied right now. Every order shows on the table's phones and the waiter's, a value cap sends large orders to approval, and rotating the code ends it. Competitors accept similar friction: Petpooja's [scan-and-order page](https://petpooja.com/poss/scan-and-order) describes staff validating orders with a one-time code.

**Moving and merging.** On a transfer, the guests' phones follow, because they are tied to the visit, and open calls move with the party. Joining a *free* table simply adds it to the visit. Joining an *occupied* table merges the two parties: the other visit's orders, phones and calls move to the one the waiter is standing at, guest counts add up, the earlier start time is kept, and the other visit is marked `merged`. Its phones get `session.merged`, their stream ends, and they reconnect into the joined visit. A merge is refused while either bill is being prepared. Freeing one table of several keeps the party at the rest; the last table cannot be freed, only closed.

Order labels name every table the party sits at ("1 + 2"). After the visit ends they name the tables it had at the end, so closing a table does not rename its orders in history.

**Waiter orders** are confirmed at once and go to the kitchen. A phone that sends an order for a table that already has a party adds it to that party, following a merge if there was one. An order taken more than 10 minutes ago (it waited in the phone's queue) is refused with `TABLE_CHANGED` if the table is now free, or now holds a party that arrived after it was taken: the waiter checks who sits there and sends it again.

**Taking a dish back.** A waiter may cancel a dish, or a whole order, with a reason while nothing in it has been started and it was accepted less than 5 minutes ago. After that, or once the kitchen has started, a manager confirms with their PIN on the same device. Five wrong PINs lock that manager's PIN for 5 minutes. Cancelled quantities stay on the order, struck through, with their reason; nothing is deleted. Nothing can be taken back once the bill is being prepared; that is a void, in Phase 5.

## 5.6 When things go wrong on the floor

| Situation | System behaviour |
|---|---|
| Nobody accepts a QR order | Sound repeats every 20 s; after 60 s all waiters are alerted; after 3 min the guest sees "Please call our staff" |
| Dish runs out after ordering | Kitchen taps "Can't make": the dish is cancelled with a reason, the waiter is told, and it is marked sold out |
| Guest wants another dish after the bill | **Reopen**: the bill is voided with a reason, ordering resumes, a new bill is issued later |
| Guest leaves without paying | A manager closes the table as "unpaid" with a reason. The bill stays issued with its due amount and shows in the leakage report. The accountant decides its tax treatment |
| Table opened by mistake | Close with no orders: session `cancelled`, not counted |
| Table closed while a QR order still waits | Refused with `ORDERS_WAITING`: accept or reject it first |
| Waiter's phone loses the connection mid-order | The order waits on the phone and goes when it is back; see 5.10 |
| Kitchen printer out of paper or unplugged | The agent tries once more, then reports the job failed. Kitchen screen and till show a red banner naming the printer and the reason, with "Print again". The ticket stays on the kitchen screen meanwhile |
| Print agent restarts in the middle of a job | The job has no answer; after 60 seconds it goes out again, marked DUPLICATE |
| Print agent not running | Slips wait in the queue. Once something waits and no agent has asked for work for 90 seconds, the same banner says so |
| A dish was bad, after the bill was paid | "Give dishes back" on the Bills page, with a manager's PIN: a credit note under its own number, the money handed back from the drawer or by UPI at once, or shown as owed to the guest |
| Guest pays the gateway QR after paying cash, or twice, or the wrong amount | The money is kept as an extra payment, the bill shows it to hand back, and the audit log names it. A wrong amount does not pay the bill |
| The gateway's webhook never arrives | The till's "Check now", or the check every 30 seconds, asks the gateway; the bill turns paid by itself |
| Two tills take payment for one bill at once | The bill row is locked; the second is refused once nothing is due (`BILL_OVERPAID`), and the cashier sees the bill paid |
| The drawer does not match at close | The cashier counts without seeing the expected amount; the close shows "₹X short" or "₹X more than expected" and keeps both figures |

## 5.7 What updates, for whom

| Event | POS | Waiter | Kitchen | Guest |
|---|---|---|---|---|
| `order.placed` | Pending list | Sound | – | "Sent" |
| `order.confirmed` | Running total | Total | New ticket, sound | "Accepted" |
| `ticket.changed` | Ready list, sound | Ready list, sound | Card moves on | "Preparing", "Ready, on its way" |
| `printing.failed` | Red banner | – | Red banner | – |
| `order.item_cancelled` | Total | Notice | Struck through, sound | Removed |
| `service.requested` | Badge | Alert | – | "On the way" |
| `service.resolved` | Badge cleared | – | – | Button back |
| `session.moved`, `session.merged`, `session.changed` | Floor, table | Floor, table | – | Table name; a merged phone reconnects |
| `guest.moved` | – | – | – | The phone ordered into a new visit: it reconnects |
| `bill.issued` | Table: billing | Table: billing | – | Final bill |
| `bill.voided` | Table: ordering again | Table | – | Ordering again |
| `payment.recorded` | Due amount, drawer | – | – | – |
| `bill.credited` | Bill, drawer | – | – | – |
| `shift.changed` | Drawer | – | – | – |
| `session.closed` | Table free | Table free | – | Receipt, feedback |
| `menu.availability_changed` | Greyed out | Greyed out | – | Greyed out |

## 5.8 Event architecture (real time)

```mermaid
flowchart LR
    T["Transaction:<br/>change + event row<br/>with seq 812"] -- commit --> DB[("domain_events")]
    T -- "NOTIFY branch:812" --> I1["API server 1"]
    T -- "NOTIFY branch:812" --> I2["API server 2"]
    I1 --> P["POS, kitchen"]
    I2 --> W["Waiters, guests"]
    P -. "missed something?<br/>changes?after=809" .-> DB
```

**The push is only a hint. The numbered log is the truth.** That one idea solves most real-time problems:

| Problem | Why it is solved |
|---|---|
| Event sent but the change was rolled back | Impossible: both are in one transaction, and PostgreSQL sends `NOTIFY` only on commit |
| Change saved but the event lost | The event is a stored row. Servers also look for new rows every 5 seconds, in case a notification was missed |
| Events out of order | Each branch has one counter, locked until commit, so numbers match commit order |
| Duplicate event | The client ignores any number it has already passed |
| Wi-Fi drops for 40 seconds | The browser reconnects and sends its last number; the server sends the rest |
| Tablet asleep for 3 days | Events older than 48 h are gone, so the server says "reload" and the client takes a fresh snapshot |
| Request sent, answer lost | The client retries with the same key and gets the original answer |
| Server restart or deploy | Clients reconnect after a random 0–5 s, so they do not all arrive together |
| Screen looks live but is frozen | A heartbeat every 20 s; after 45 s of silence the screen shows "Reconnecting", and the kitchen screen shows it large |

Events carry IDs and a status, not full records. On receiving one, the app refreshes the affected query, so processing it twice is harmless. Every new connection starts with `hello` and the current number; if that differs from the last number the screen saw, it reloads what it shows. That covers anything loaded just before the stream opened, without numbering every snapshot.

Guests connect to a separate stream filtered by their table session, and only while the page is visible and an order is active. A call made after the phone's visit ended has no visit of its own; its events go to the stream of the visit the phone last belonged to, so the phone still sees the waiter coming and the call ending.

The randomised test (`npm run test:random`) checks all of this: waiters, tills and phones as real query caches following the stream, with dropped connections and outages, ordering, merging and closing at random. After every round each screen must show what the database says.

**Known limits.** `NOTIFY` briefly serialises commits across the whole database, which is fine for tens of writes per second and worth measuring at several hundred. It also needs a direct or session-mode connection to Supabase, not the transaction pooler. Test that in Phase 1.

## 5.9 When the restaurant loses internet but guests do not

Guests use mobile data, so they can keep ordering while the restaurant's broadband is down. Nobody would see those orders. Enrolled POS and waiter devices therefore send a heartbeat every 20 seconds. If none arrives from a branch for 60 seconds, the server pauses QR ordering for it and guests see a view-only menu with "Please order with our staff". It resumes by itself.

**The cheapest fix is not software:** recommend a 4G router or phone hotspot as a backup in the onboarding checklist. It covers most outages.

## 5.10 Offline architecture

A truthful summary first: **one device can work offline safely. Several devices working together offline need a server inside the restaurant.** Anyone promising more in a browser has not solved synchronisation. So it is built in three stages.

| Stage | When | What works without internet |
|---|---|---|
| **1 Resilient** | Phase 4 (built) | Menu and floor stay visible. Waiter orders queue and send later. No billing |
| **2 Offline till** | Phase 9 | One nominated terminal takes orders, prints tickets and bills, records cash |
| **3 Local hub** | Only if customers pay for it | The print agent grows into a small local server, so waiters, kitchen and till keep working together |

### What works at each stage

| Operation | Stage 1 | Stage 2, till only | Needs internet because |
|---|:-:|:-:|---|
| See menu, tables, open orders | ● | ● | |
| Take a waiter order | Queued | ● | |
| Kitchen gets it | Paper or voice | Printed by the till | Screens cannot see each other |
| Issue a GST bill | | ● | |
| Cash, or card on a separate machine | | ● | |
| UPI by direct QR, staff check their phone | | ● | |
| Gateway UPI, gateway refund | | | The gateway must confirm |
| QR ordering | | | Guests reach the cloud, not the till |
| Merge, transfer, void, refund | | | Too easy to conflict with other devices |
| Edit menu, staff, settings | | | Same |
| WhatsApp receipt | | Sent later | |

### Stage 1 as built

- The POS and waiter app install as an app; in a production build a service worker keeps the app itself available, and what the screens last showed is kept in IndexedDB, so a reload without a connection shows the floor, menu and orders as they were.
- **Save first, then send.** Tapping Send stores the order in an outbox in IndexedDB and empties the table's draft in the same step; only then does it go out. The key is made on the phone, so sending it twice does nothing.
- The outbox is sent in order, by one tab at a time, whenever the connection returns. An order the server refuses (table changed, bill being prepared) goes back into that table's draft, added to anything typed since, with the reason; the waiter decides. Nothing is dropped without someone choosing to.
- Unsent orders show on the floor ("Not sent"), on the PIN screen and in a notice, and closing the tab asks first.
- The screen locks when idle only while connected, so a waiter in a dead zone is not locked out of their queue.

Stage 2 will reuse this outbox for the till's commands.

### How it works (stage 2)

```mermaid
flowchart LR
    UI["Screen"] --> CMD["Command:<br/>id, type, data,<br/>device time, staff"]
    CMD --> IDB[("IndexedDB:<br/>outbox + local copy")]
    IDB --> UI
    IDB -- "in order, when online" --> SYNC["POST /sync/commands"]
    SYNC --> AP{"Server applies<br/>each one once"}
    AP -- ok --> ACK["Acknowledge and remove"]
    AP -- "cannot apply" --> EXC["Sync review list<br/>for the manager"]
```

- **Commands, not data.** The device sends "add 2 Naan to this visit", never "the order now looks like this". Commands from two devices combine; whole records overwrite each other.
- **Unique IDs** are created on the device, so nothing is renumbered later. The friendly order number comes from the server; offline tickets show a device number such as `A1-07`.
- **Duplicates** are stopped by the same unique keys as online. Sending the queue twice does nothing.
- **Invoice numbers.** Each till has its own series (`A1/2627/…`) that only it may use. It continues counting offline without asking anyone, which the GST numbering rule allows.
- **Only one offline till per branch.** The server grants the role while online. Another device cannot take it until the first has synced or a manager revokes it.
- **Clock.** The device stores its offset from server time at the last contact. A till whose clock moved by more than 5 minutes is flagged.

### Conflicts

| Conflict | Rule |
|---|---|
| Offline order for a session that was closed meanwhile | Goes to the review list. Never dropped, never attached to a new party |
| Offline bill, while another device added an order | **The printed bill stands**, because the guest has it and has paid. The extra item appears as unbilled for the manager |
| Dish sold out in the cloud, sold offline | Accepted. It was already cooked |
| Menu price changed while offline | The offline price stands; it was printed |
| Two sessions opened on one table | Both kept; the manager merges or confirms |
| Invoice number out of sequence | Sync stops for that till and alerts support. This should never happen, so it means a bug |
| Staff member disabled while offline | The action is kept and flagged |

The principle: **what physically happened wins**. Food cooked, cash taken and paper printed are facts, and the server's job is to record them and show a person anything that does not fit.

### What can still be lost

- Anything on a till that breaks before syncing. The screen shows the unsynced count and warns before closing the browser.
- Browsers may delete local data. Persistent storage is requested and the app is installed, which reduces the risk. Windows and Android with Chrome are supported for offline billing; iPad is not.
- Offline limit of 24 hours, after which the till asks for a connection.
