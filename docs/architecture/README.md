# Restaurant POS and QR Ordering: Architecture

Status, 9 December 2026: design accepted. Phases 1 to 6 are built and tested locally, not yet deployed; Phase 6 waits for the accountant and the gateway account. See [07 §7.3](07-delivery-plan.md).

## Where each deliverable is

| # | Deliverable | Document |
|---|---|---|
| 1 | Product requirements, business model | [01-product-requirements](01-product-requirements.md) |
| 2 | System architecture and diagram | [02-system-architecture](02-system-architecture.md) |
| 3 | Module architecture | [02 §2.4](02-system-architecture.md) |
| 4 | ER diagrams | [03-database](03-database.md) |
| 5 | Schema, relationships, constraints, migrations | [03-database](03-database.md), [database/migrations/](../../database/migrations/) and [sql/](sql/) |
| 6 | API | [04-api-auth-security](04-api-auth-security.md) |
| 7 | Authentication, authorisation, security | [04 §4.4 onwards](04-api-auth-security.md) |
| 8 | QR ordering workflow, Table 3 scenario | [05 §5.1–5.6](05-workflows-realtime-offline.md) |
| 9 | Order, kitchen, billing workflow | [05 §5.2](05-workflows-realtime-offline.md) |
| 10 | Real-time events | [05 §5.7–5.9](05-workflows-realtime-offline.md) |
| 11 | Offline synchronisation | [05 §5.10](05-workflows-realtime-offline.md) |
| 12 | Pages, navigation, design direction | [06-ui-ux](06-ui-ux.md) |
| 13 | Folder structure | [07 §7.1](07-delivery-plan.md) |
| 14 | Roadmap by phase | [07 §7.3](07-delivery-plan.md) |
| 15 | Testing and deployment | [07 §7.4–7.5](07-delivery-plan.md) |

Diagrams are written in Mermaid. GitHub shows them directly. VS Code's preview may need a Mermaid extension.

## The design in ten lines

1. One Node.js application with strict internal modules, next to a PostgreSQL database in Mumbai.
2. Browsers talk only to your domain, never to Supabase.
3. Restaurant data is separated by four independent layers, and the database enforces three of them.
4. A table is furniture; a *session* is one party's visit. Orders and bills belong to the visit.
5. A QR code says which table, not who is there. Staff accept the first order of each visit.
6. Every submission has its own key, so a retry can never create a second order.
7. Live updates are hints; a numbered event log is the truth, so a reconnecting screen always catches up.
8. Issued bills are frozen. Corrections are a void or a credit note, with a name and a reason.
9. Money counts as received only when staff or the gateway confirm it.
10. Offline billing comes later, on one till, but invoice numbering and IDs are ready for it now.

## Decisions for you

| # | Question | My recommendation | Needed by |
|---|---|---|---|
| 1 | Accept the changes to your stack? Fastify for Express, Cloudflare for Vercel, own event stream for Supabase Realtime | Yes, reasons in [02 §2.2](02-system-architecture.md) | Phase 1 |
| 2 | Product name and domain | Buy the domain now; it is printed in every QR code and **cannot change later** without reprinting | Phase 1 |
| 3 | Who is the pilot restaurant? | 10–25 tables, mostly dine-in, owner on site, near you | Phase 2 |
| 4 | Which accountant reviews GST? | One with restaurant clients | Phase 5 |
| 5 | Prices | Test [the proposed plans](01-product-requirements.md) with pilots; ask Petpooja for its billing period first | Phase 7 |

## Facts to re-check

These came from web research on 8 December 2026. Some sources were secondary, and rules change.

| Fact | Confidence | Check with |
|---|---|---|
| Supabase access in India restored in March 2026 | Medium, nothing newer found | Test on Jio and Airtel in Phase 1 |
| Supabase prices | High, from its pricing page | Same page |
| Petpooja price levels | High for amounts; billing period unknown | Their sales team |
| 5% GST for standalone restaurants | High | Accountant |
| Invoice numbering rule | High, official CBIC text | Accountant |
| UPI merchant fee above ₹2,000 | Medium, press only | Bank or NPCI |
| Razorpay fee and QR expiry | Medium, sources disagree | Razorpay |
| Data protection dates | Medium, legal commentary | Lawyer |
| Service-charge enforcement | High, several legal sources | Lawyer |
