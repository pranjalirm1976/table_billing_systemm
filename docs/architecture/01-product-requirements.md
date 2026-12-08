# 1. Product Requirements (Deliverable 1)

## 1.1 The product in one paragraph

A subscription POS for small and medium Indian dine-in restaurants. Guests order from their own phone by scanning a QR code on the table, waiters order from theirs, and both land in one queue, one kitchen and one bill. The owner sees the day's business from anywhere. You run the platform from a separate Super Admin dashboard.

## 1.2 Who uses it, and what a busy hour feels like

| Person | Situation at 9 pm on Saturday | What the product owes them |
|---|---|---|
| Guest | Hungry, on 4G, has never seen the site | Menu visible in about 2 seconds, no login, certainty that the order went through |
| Waiter | 6 tables, one hand free, noisy room | Order in under 20 seconds, told when food is ready |
| Cook | Wet hands, 2 metres from a screen | Huge text, one tap per step, oldest ticket first |
| Cashier | Queue of 4 people wanting to leave | Print and settle a bill in 3 taps; never a wrong total |
| Manager | Interrupted every minute | Approve a discount with a PIN without leaving the spot |
| Owner | Often not on site | Trust the numbers; see cancelled, voided and discounted money |
| You | Supporting many restaurants | Know who is stuck or about to leave, without reading their sales |

Three principles follow from this and settle most later arguments:

1. **The floor never stops.** Nothing we do, including an expired subscription, may block billing a table that is already eating.
2. **Every rupee that disappears leaves a name.** Discounts, voids, cancelled dishes and refunds need a reason and a person.
3. **Staff can always do what a guest can do.** QR is a channel, never the only one.

## 1.3 Scope

**MVP** means what a pilot restaurant needs to run a full day on this system and nothing else.

| Module | MVP (Phases 1–8) | Later |
|---|---|---|
| 1 Dashboard | Today's revenue, orders, tables, pending orders and payments, QR vs waiter, bestsellers, recent payments | Custom dashboards, targets |
| 2 Tables | Areas, live status, open, transfer, merge, duration, release, manual "reserved" | Floor-plan drawing, timed reservations, waiting list |
| 3 QR ordering | Everything you listed, plus approval rules and automatic pause | Pre-order, guest accounts |
| 4 Menu | Everything you listed, plus "sold out today", serving hours, short codes, Hindi names | Combos, happy-hour pricing, price per branch |
| 5 Orders | QR and waiter orders, cancellation with reasons, history | Takeaway and delivery (schema already allows them) |
| 6 Kitchen | Screen, stations, timers, late alerts, **printed kitchen tickets** | Course firing, prep forecasting |
| 7 Billing | GST, bill of supply, discounts, both split types, void, credit note, print, PDF, WhatsApp link | E-invoicing for larger chains |
| 8 Payments | Cash, card, UPI confirmed by staff, UPI confirmed by gateway, mixed, refunds, **cash shifts** | Card terminal integration |
| 9 Reports | Everything you listed, plus GST summary and a leakage report | Forecasts, menu engineering |
| 10 Staff | Five roles, PIN login, staff per branch | Custom roles, attendance |
| Offline | Short drops survived: cached menu and floor, queued waiter orders | Full offline billing terminal (Phase 9) |
| Platform | Onboarding, plans, trial, manual and online renewal, tickets | Reseller accounts |

**Not building:** accounting, payroll, our own payment wallet, a native guest app.

## 1.4 What was missing from your brief

These were not in the requirements, but a restaurant would hit most of them in its first week.

| # | Gap | Why it matters | Where it is handled |
|---|---|---|---|
| 1 | **Thermal printing** | Most kitchens run on paper tickets, and browsers cannot silently print to three printers | Print agent, Phase 5 |
| 2 | **Orders from outside the restaurant** | A photo of the QR code works from home | Approval mode, [05 §5.5](05-workflows-realtime-offline.md) |
| 3 | **Restaurant offline while guests are online** | Guests on 4G keep ordering into a screen nobody sees | Heartbeat pauses QR automatically |
| 4 | **Business day** | A 12:40 am bill belongs to yesterday's sales | `business_date` with a configurable start (04:00) |
| 5 | **Cash shifts** | Without counting the drawer, theft and mistakes look the same | Phase 6 |
| 6 | **Adding a dish after the bill is printed** | Happens daily; editing an issued GST invoice is not acceptable | Void and re-issue, one button |
| 7 | **PIN login and shared devices** | Waiters have no work email and share phones | Device enrolment plus PIN |
| 8 | **Manager override** | A cashier needs 15% off approved now | Manager PIN on the cashier's screen, both names stored |
| 9 | **GST composition and unregistered restaurants** | They may not charge tax or issue tax invoices | `gst_scheme` picks the document type |
| 10 | **Alcohol** | Outside GST; state VAT applies | Separate tax group with a `vat` component |
| 11 | **Service charge** | Regulators are fining restaurants for adding it by default (below) | Deliberately not built as an automatic charge |
| 12 | **Menu onboarding** | Typing 150 dishes is where trials die | Spreadsheet import in Phase 2, done for them during the pilot |
| 13 | **Data protection law** | Guest phone numbers are personal data | [04 §4.8](04-api-auth-security.md) |

**Service charge is a legal risk for you too.** In March 2025 the Delhi High Court [upheld the consumer authority's guidelines](https://www.business-standard.com/india-news/delhi-hc-bans-mandatory-service-charges-calls-it-unfair-trade-practice-125032800820_1.html) against mandatory service charge. In 2026 the authority [fined Chaayos ₹50,000](https://www.scconline.com/blog/?p=390990), noting that the charge came from the billing software adding it to every bill. Expect restaurants to ask for this feature. The design offers a guest-chosen tip instead, recorded separately from the bill.

## 1.5 Non-functional targets

| Area | Target | Reasoning |
|---|---|---|
| Order reaches POS and kitchen | under 2 s for 95% of orders | Slower and staff start walking to check |
| POS tap response | under 100 ms, from local cache | Speed is what cashiers judge a POS on |
| QR menu first view | under 2.5 s on 4G, under 150 KB of script | Guests give up and call the waiter |
| Availability | 99.9% between 11:00 and 01:00 IST | Deploys happen 04:00–08:00 |
| Data loss after a disaster | at most 5 minutes | Lost invoices are a tax problem |
| Recovery after a disaster | under 2 hours | Survivable on paper for one service |
| First-year scale | 100 branches | |
| Scale without redesign | 1,000 branches | Estimate in [02 §2.6](02-system-architecture.md) |

## 1.6 Success measures

- A new restaurant reaches its first real bill within 48 hours of signing up.
- A new waiter takes a correct order within 10 minutes of first use.
- At least 30% of orders come through QR after one month. If not, the QR flow has a problem.
- Trial to paid above 25%, and monthly paid churn below 3%.

## 1.7 Business model

### What the market shows

Petpooja, the best-known Indian competitor, [lists](https://petpooja.com/pricing) a ₹12,000 base plan and ₹20,000 and ₹30,000 tiers before tax. QR ordering, the kitchen display and the waiter app appear only in the two higher tiers. **The page does not state a billing period.** The reasoning below assumes yearly, so call their sales team to confirm before you publish prices.

### What one restaurant costs you

| Cost per branch per month | At 50 branches | At 200 branches | Basis |
|---|---|---|---|
| Infrastructure | ₹360 | ₹120 | About $200 then $270 a month in total, at an assumed ₹90 per dollar |
| Support and onboarding | ₹500 | ₹300 | One person at ₹25,000; a support person can serve about 80 branches |
| Payment fees on the subscription | ₹25 | ₹25 | About 2% plus GST |
| **Total** | **≈ ₹885** | **≈ ₹445** | |

**Support is the main cost, not servers.** Every choice that prevents a phone call is worth more than one that saves server money. It also means a very cheap plan loses money until you have scale.

### Recommended plans (per branch, before 18% GST)

| | Basic | **Professional** | Premium |
|---|---|---|---|
| Monthly | ₹699 | **₹1,299** | ₹2,299 |
| Yearly (about 2 months free) | ₹6,999 | **₹12,999** | ₹22,999 |
| For | Small café, under 10 tables | Dine-in, 10–30 tables | Busy or multi-branch |
| Billing, GST, waiter orders, kitchen tickets | Yes | Yes | Yes |
| QR | View-only menu | **QR ordering** | QR ordering, own branding |
| Kitchen display | No | Yes | Yes, all stations |
| Devices | 2 | 8 | 25 |
| Reports | Sales and GST | All | All, plus export and multi-branch |
| Gateway-verified UPI | No | Yes | Yes |
| Inventory, loyalty (when built) | No | Add-on | Included |
| Support | Chat | Chat and phone | Priority |

Why these numbers:

- **Professional is the product.** At ₹12,999 a year it sits about 35% under the competitor tier that includes QR and kitchen display, which gives an owner a reason to risk a new vendor.
- **Basic exists to be outgrown.** It covers its cost only at scale. Keep onboarding self-service on this plan.
- **Premium** pays for the branches that use support most.
- **Push yearly.** Restaurants close and change hands often, and yearly payment funds onboarding.
- **Never charge per order or a share of sales.** It punishes QR adoption and makes owners hide sales from the system.

These prices are a hypothesis. Test them with the pilot restaurants by asking for real payment, not opinions.

### Subscription lifecycle

```mermaid
stateDiagram-v2
    [*] --> trialing: sign up, 14 days of Professional, no card
    trialing --> active: pays
    trialing --> restricted: trial ends
    active --> past_due: renewal not received
    past_due --> active: pays
    past_due --> restricted: 7 days of grace end
    restricted --> active: pays
    restricted --> cancelled: 60 days or on request
    cancelled --> [*]
```

- **Reminders** by email and in the owner's view at 7, 3 and 1 days before expiry. Never on the waiter or kitchen screens.
- **Restricted** starts only at the beginning of a business day, never mid-service. It turns off QR ordering, the kitchen screen and menu editing. Basic billing, reports and data export still work. Holding tax records hostage would be wrong and would create enemies.
- **Feature limits** are read from `plan_entitlements` and checked by the API. The interface hides what the API would refuse.
- **Price changes** create a new plan version; existing customers stay on theirs until you move them.
- **The first 20 customers** pay by bank transfer or UPI link, and you mark it in Super Admin. Automated recurring payment comes after that, because it is not what makes the first 20 stay.
