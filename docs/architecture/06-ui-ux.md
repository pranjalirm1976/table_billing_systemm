# 6. Interface Structure (Deliverable 12)

Three separate web apps, because their users, devices and risks have nothing in common. A bug in the guest menu cannot break the till, and Super Admin code never reaches a restaurant's browser.

| App | Address | Device | Optimised for |
|---|---|---|---|
| Guest menu | `qr.` | Any phone, 4G | First view speed |
| Restaurant POS | `pos.` | Windows, tablet, phone, kitchen screen | Taps per task |
| Super Admin | `admin.` | Laptop | Finding who needs help |

## 6.1 Navigation

```text
RESTAURANT POS                         GUEST MENU                     SUPER ADMIN
├─ Floor          (home)               ├─ Menu                        ├─ Today (who needs attention)
│  └─ Table                            │  ├─ Search, veg filter       ├─ Restaurants
│     ├─ Orders · running bill         │  └─ Dish (sheet)             │  └─ Profile · plan · usage
│     ├─ Add dishes                    ├─ Cart (sheet)                │     · devices · tickets · access
│     ├─ Transfer · merge              ├─ My table                    ├─ Onboarding (by stage)
│     └─ Bill → pay → close            │  ├─ Order status             ├─ Subscriptions
├─ Orders         (pending · history)  │  ├─ Running total            │  └─ Expiring · overdue · payments
├─ Kitchen        (own full screen)    │  ├─ Call waiter              ├─ Plans
├─ Bills          (find · reprint)     │  └─ Request bill             ├─ Support
├─ Menu           (dishes · sold out)  └─ Receipt and feedback        ├─ Analytics
├─ Reports                                                            └─ Team · audit
└─ Settings
   Branch · tables and QR · tax ·
   payments · printers · devices ·
   staff · subscription
```

**Each role opens on its own work and sees only its own menu.**

| Role | Opens on | Sees |
|---|---|---|
| Waiter | Floor | Floor, Orders |
| Cashier | Floor | Floor, Orders, Bills, Sold out, Shift |
| Kitchen | Kitchen | Kitchen, Sold out |
| Manager | Floor | All except tax, payment and subscription settings |
| Owner | Dashboard | Everything |

The dashboard is *not* the home screen for staff. During service nobody needs a chart.

**As built (Phase 7):** the owner still opens on the floor, because in a small restaurant the owner also runs it; the dashboard is the first item of the menu, called Today. It refreshes from the live events and every minute.

**As built (Phase 7, Super Admin and plans):** Super Admin has Today, Restaurants (with a profile that also takes payments and plan changes), Support, Plans, Analytics and Audit; onboarding is the "Stuck in setup" list on Today and the setup steps on each profile, and subscriptions live in the profile. Team management stays a script (`database/create-platform-admin.ts`). In the restaurant app, Settings gained Plan (what the plan includes, payments, reminders sent) and Help (questions to support, and letting support look). What the plan lacks is hidden: the Kitchen menu item, the kitchen screen as a device type, the gateway, and reports beyond Sales and GST, which show a note instead.

**As built (Phase 8, launch):** Help moved out of Settings into the main menu for everyone: short guides for each role (owners see the setup ones too), questions to support, and letting support look. A Setup page lists twelve steps, ten of them needed, each worked out from what the restaurant has done, each linking to the screen that does it; the home screen shows the next four until the owner hides them. "Add the sample menu and tables" fills an empty restaurant with twelve dishes and six tables marked "Sample", and removes them again in one tap: the demo mode. Settings, Your data downloads everything as spreadsheets. The table tiles, dish buttons and menu rows say their whole state to a screen reader ("Table 3, Free, 4 seats"), and an automated check (axe, WCAG 2.1 AA) runs on 15 screens in the browser tests. Back-office pages load when first opened, and the shared shapes the till needs no longer bring the validation library: the till's script fell from 673 KB to 522 KB (160 KB compressed).

## 6.2 Key screens

### Floor (the screen that is open 12 hours a day)

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ Ground floor   Terrace          3 waiting orders        ● Live   Ravi ⌄  │
├──────────────────────────────────────────────────────────────────────────┤
│ ┌───────────┐ ┌───────────┐ ┌───────────┐ ┌───────────┐ ┌───────────┐   │
│ │ 1         │ │ 2    0:48 │ │ 3    1:12 │ │ 4    0:05 │ │ 5         │   │
│ │           │ │ ₹1,240    │ │ ₹920      │ │ New order │ │ Reserved  │   │
│ │ Free      │ │ Eating    │ │ Wants bill│ │ ACCEPT    │ │ 8:30      │   │
│ └───────────┘ └───────────┘ └───────────┘ └───────────┘ └───────────┘   │
└──────────────────────────────────────────────────────────────────────────┘
```

- Tables that need a person are visually loud; the rest stay quiet. A free table is nearly blank.
- A new QR order can be accepted on the tile, without opening the table.
- Status is always a **word and a colour**, never colour alone.

### Table and order entry

```text
┌───────────────────────────────────────┬──────────────────────────────────┐
│ Search or code  [ 104            ]    │ Table 3 · 4 guests · 1:12        │
│ Popular  Starters  Mains  Breads ...  │ #47 phone   Paneer Tikka     280 │
│ ┌──────────┐ ┌──────────┐ ┌─────────┐ │ #48 phone   Veg Biryani      260 │
│ │Paneer    │ │Veg       │ │Dal      │ │ #49 phone   Cold Coffee ready140 │
│ │Tikka  280│ │Biryani260│ │Makhani  │ │ ─ New ─────────────────────────  │
│ └──────────┘ └──────────┘ └─────────┘ │ 2 × Butter Naan          − 2 + 90│
│                                       │ Running total             ₹770   │
│                                       │ [ Send to kitchen ]   [ Bill ]   │
└───────────────────────────────────────┴──────────────────────────────────┘
```

- One tap adds a dish. The options sheet opens only when a choice is required.
- Typing `104` then Enter adds dish 104. Experienced cashiers will not touch the mouse.
- On a waiter's phone this becomes two steps: dishes, then review.

### Payment

```text
┌──────────────────────────────────────┐
│ Table 3                    ₹869 due  │
│ [ Cash ]   [ UPI ]   [ Card ]        │
│ Received   [₹869] [₹900] [₹1,000]    │
│ Change     ₹31                       │
│ Split equally · Split by dish        │
│ [ Take ₹869 and close table ]        │
└──────────────────────────────────────┘
```

The button states exactly what it does, with the amount.

### Kitchen

```text
┌─ TANDOOR ────────────────────────────────────────────────── ● LIVE ──────┐
│ ┌─ TABLE 7 ─── 18 min ─┐ ┌─ TABLE 3 ──── 6 min ─┐ ┌─ TABLE 4 ── NEW ───┐ │
│ │ LATE                 │ │ 1 × PANEER TIKKA     │ │ 4 × BUTTER NAAN    │ │
│ │ 2 × TANDOORI ROTI    │ │     Less spicy       │ │                    │ │
│ │ [ READY ]            │ │ [ READY ]            │ │ [ START ]          │ │
│ └──────────────────────┘ └──────────────────────┘ └────────────────────┘ │
│ To make now:  Butter Naan 4 · Tandoori Roti 2 · Paneer Tikka 1           │
└──────────────────────────────────────────────────────────────────────────┘
```

- Dark, readable from two metres, and the whole button row is the touch target.
- Oldest first, and tickets never reorder under a moving hand.
- Special instructions are as large as the dish name, because missing one means remaking the dish.

### Guest menu

```text
┌─────────────────────────┐   ┌─────────────────────────┐
│ Spice Garden   Table 3  │   │ Your table              │
│ [ Search dishes       ] │   │ Paneer Tikka            │
│ Veg only ○   Starters ⌄ │   │   Preparing             │
│ ┌─────────────┐ ┌─────┐ │   │ Cold Coffee             │
│ │■ Paneer     │ │photo│ │   │   Ready, on its way     │
│ │  Tikka  ₹280│ │ ADD │ │   │ So far  ₹920 + taxes    │
│ └─────────────┘ └─────┘ │   │                         │
│ ┌─────────────────────┐ │   │ [ Call waiter ]         │
│ │ 2 items · View cart │ │   │ [ Request bill ]        │
│ └─────────────────────┘ │   └─────────────────────────┘
```

- The table number is always visible, so a guest who moved notices.
- No login, no phone number, no pop-up before the food.
- After submitting: "Sent to the restaurant" until staff accept, then "Accepted". Never claim more than is true.
- A dish without a photo gets a clean text row, not a grey placeholder. Most menus will have few photos.

## 6.3 Tap budget

If a change breaks a budget, the design is wrong.

| Task | Maximum |
|---|---|
| Accept a QR order | 1 tap |
| Waiter: three simple dishes to the kitchen | 6 taps |
| Cashier: occupied table to paid in cash | 4 taps |
| Kitchen: next status | 1 tap |
| Mark a dish sold out | 3 taps |
| Guest: scan to submitted order, one dish | 4 taps |

## 6.4 Visual direction

| | Choice | Reason |
|---|---|---|
| Typeface | **Anek** (Latin, Devanagari and other Indian scripts) | One family for English and Indian-language menus; open source |
| Numbers | Fixed-width figures, right-aligned | Totals must line up |
| Colour | Near-white surfaces, dark green-black text, one deep green for actions | Calm for a 12-hour shift |
| Amber and red | Only for waiting and late | If decoration uses red, urgency disappears |
| Shape | Small corner radius, thin lines, no shadows on lists | More information per screen |
| Motion | Only to show that something changed, under 150 ms | Staff must not wait for animation |
| Guest menu | Restaurant's logo and one accent colour, contrast checked by us | Their brand, still readable |

**Avoided on purpose:** rows of identical metric cards, gradients, an icon beside every word, charts without a question behind them. The dashboard answers four questions in order: How is today compared with the same weekday last week? What needs attention now? What is selling? Where is money leaking?

## 6.5 Rules for every screen

- Touch targets of at least 48 px on staff screens and 64 px in the kitchen.
- A destructive action names its effect ("Void bill A1/2627/000042") and asks for a reason instead of "Are you sure?".
- Prefer undo to confirmation for harmless actions.
- Each screen has designed states for loading, empty, offline and error. Empty states say what to do next.
- Alerts use sound and a visual. The kitchen must tap once at shift start, because browsers block sound until then.
- Interface languages: English and Hindi at launch, with text kept outside the code so others can follow.
- Contrast to WCAG AA, and full keyboard use at the till.
