# Phase 9.1: Offline till

The design is in [05 §5.10](../architecture/05-workflows-realtime-offline.md). This note fixes the scope, the decisions left open there, and when it is done.

## Why first

A restaurant that loses its internet in the middle of dinner and cannot bill will drop a cloud POS. Stage 1 already keeps the floor visible and queues waiter orders. Stage 2 lets **one till** keep billing until the line returns.

## Features

| | In | Not in |
|---|---|---|
| Nominating | A manager makes one device per branch the offline till, while online. It keeps the role until a manager moves it | Two offline tills in one branch |
| Taking orders | New orders on any table, from the menu as it last was, with choices and notes | Moves, merges, voids, giving dishes back |
| Kitchen | Slips printed by the till's own print agent | Kitchen screen, waiter phones |
| Bills | A GST bill from the till's own invoice series, with discounts the till's staff may give | Splitting by dish, credit notes |
| Payments | Cash, card on a separate machine, UPI by the restaurant's own QR | Gateway UPI, refunds |
| Cash drawer | Cash in and out recorded against the open drawer | Opening or closing a drawer |
| Syncing | Every command sent in order once online, each applied once | Editing the queue by hand |
| Review | A list for the manager of everything that did not fit, with the rule that decided it | |

## Decisions left open in 05, now made

| Question | Decision | Reason |
|---|---|---|
| How the till prints without internet | The print agent runs on the till computer. The till sends jobs to `http://localhost:9180`, which Chrome and Edge allow from an HTTPS page once the restaurant grants the site local-network access, a one-time prompt. If no agent answers, the browser's own print dialog prints an 80 mm page | Browsers cannot reach a network printer by themselves. A local agent is the only reliable way, and the dialog is the fallback |
| Bill numbers | The till's series, which already exists, numbers its bills on the device. Online and offline bills from that till share one gapless series | The GST rules allow one series per till, so no renumbering is ever needed |
| Prices and tax | The device keeps the menu, the tax rates in force today and the restaurant's tax registration, and uses the same calculation the server uses (`packages/domain`) | Same code, same paise |
| Order numbers | Offline orders show a device number (`A1-07`) until synced. The server then gives its own number | As in 05 |
| Which staff | Only staff who signed in on that till while online in the last 24 hours. Their PIN is checked against a hash kept on the device | No password check is possible without the server otherwise |
| Limit | 24 hours offline, then the till asks for a connection | As in 05 |
| Devices | Chrome or Edge on Windows or Android, installed as an app. Not iPad | Safari deletes stored data too readily |

## Database

- `app.offline_tills`: branch, device, granted by, granted at, revoked at. At most one active per branch.
- `app.sync_commands`: device, command id (unique), type, data, device time, received time, result, review state.
- `app.sync_reviews`: what could not be applied as sent, its rule, who resolved it.
- Bills record `issued_offline` and the device time. Reports use the device time for the business day.

## Backend

- `PUT /branches/{id}/offline-till` (`settings.manage`): grant or move the role.
- `GET /devices/me/offline-pack`: the menu, prices, tax rates, tables, open visits, the till's series and next number, and the staff hashes. Signed and dated.
- `POST /sync/commands`: up to 100 commands, applied in order, each once, each in its own transaction. The answer says, for each command, done or sent to review.
- `GET /sync/reviews` and `PUT /sync/reviews/{id}` (`reports.view`): the manager's list.
- Conflict rules exactly as in the 05 §5.10 table. What physically happened wins.

## Frontend

- Settings, Devices: "Make this the offline till".
- When offline, the till's floor and table screens keep working, with a clear "Offline: bills are kept on this till" banner and the unsynced count.
- Bill and payment screens work from the device's copy.
- A sync screen: what is waiting, what was sent, anything in review.
- Manager's review list under Orders.

## Testing

- Unit: the device's bill equals the server's bill for the 200 sample bills in [docs/billing](../billing/README.md).
- API: every command type applied once when sent twice or out of order. Every conflict rule. A second till refused the role. A series number used twice stops sync.
- Browser: the built till goes offline, takes orders at 5 tables, prints kitchen slips to a test printer, bills and takes cash and UPI, goes online, and the reports equal what was printed.
- Randomised: the existing run gains an offline till that drops for minutes at a time while waiters keep working online.

## Done when

- A till offline for 2 hours bills 30 tables, then syncs with no lost or doubled order, bill or payment.
- Every bill number is printed once and the series has no gap.
- The day's reports equal the printed bills.
- A manager resolves a review entry without help.
- **Needs a person:** one evening at the pilot with the router switched off for an hour.
