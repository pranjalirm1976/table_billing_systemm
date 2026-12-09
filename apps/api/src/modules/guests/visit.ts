import type { GuestVisit, QrOrdering, ServiceKind } from '@pos/contracts';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { GuestAuth } from '../../http/routes.ts';
import { newToken, sha256 } from '../../http/secrets.ts';
import { forGuest, loadOrders } from '../orders/index.ts';
import { loadSubscription } from '../tenancy/index.ts';

export const GUEST_HOURS = 6;

export type Scan = { qr_code_id: string; restaurant_id: string; branch_id: string; table_id: string };

/**
 * The same phone at the same table stays the same guest, so reloading the page or scanning
 * twice keeps its orders. Once that visit has ended, it is a new guest who sees nothing old.
 */
export async function joinTable(
  tx: Tx,
  scan: Scan,
  cookie?: string,
): Promise<{ guest: GuestAuth; token: string | null }> {
  const { qr_code_id, restaurant_id, branch_id, table_id } = scan;
  const known = cookie
    ? await tx
        .selectFrom('guest_sessions as g')
        .leftJoin('table_sessions as s', 's.id', 'g.table_session_id')
        .where('g.token_hash', '=', sha256(cookie))
        .where('g.expires_at', '>', sql<Date>`now()`)
        .where('g.qr_code_id', '=', qr_code_id)
        .select(['g.id', 'g.table_session_id', 's.status'])
        .executeTakeFirst()
    : undefined;
  const as = (guest_session_id: string, table_session_id: string | null) => ({
    guest_session_id,
    restaurant_id,
    branch_id,
    table_id,
    table_session_id,
  });
  if (known && known.status !== 'closed' && known.status !== 'merged') {
    return { guest: as(known.id, known.table_session_id), token: null };
  }
  const token = newToken();
  const { id } = await tx
    .insertInto('guest_sessions')
    .values({
      ...{ qr_code_id, restaurant_id, branch_id, table_id },
      token_hash: sha256(token),
      expires_at: sql<Date>`now() + make_interval(hours => ${GUEST_HOURS}::int)`,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { guest: as(id, null), token };
}

export type Branch = Awaited<ReturnType<typeof loadBranch>>;

/** Settings of QR ordering, and whether it works at this moment. */
export async function loadBranch(tx: Tx, branchId: string) {
  const { qr_max_order_paise, paused_until, ...row } = await tx
    .selectFrom('branches as b')
    .innerJoin('restaurants as r', 'r.id', 'b.restaurant_id')
    .innerJoin('tax_registrations as t', 't.id', 'b.tax_registration_id')
    .where('b.id', '=', branchId)
    .select([
      'r.name as restaurant',
      'r.prices_include_tax',
      't.scheme',
      'b.qr_ordering_enabled as enabled',
      'b.qr_approval_mode as approval_mode',
      'b.qr_max_order_paise',
      sql<Date | null>`case when b.qr_paused_until > now() then b.qr_paused_until end`.as('paused_until'),
      sql<string>`to_char(now() at time zone b.timezone, 'HH24:MI')`.as('clock'),
      // Guests have mobile data even when the restaurant is offline. If no till or waiter
      // phone can be reached, nobody would see their orders.
      sql<boolean>`exists (
        select 1 from app.devices d where d.branch_id = b.id and d.revoked_at is null
          and d.kind in ('pos', 'waiter') and d.last_seen_at > now() - interval '60 seconds')`.as('online'),
      sql<boolean>`exists (select 1 from app.tax_groups g where g.is_active)`.as('has_tax'),
    ])
    .executeTakeFirstOrThrow();
  const { entitlements } = await loadSubscription(tx);
  let state: QrOrdering['state'] = 'open';
  if (!entitlements.qr_ordering) state = 'plan';
  else if (!row.enabled) state = 'off';
  else if (paused_until) state = 'paused';
  else if (!row.online) state = 'offline';
  return {
    ...row,
    max_order_paise: Number(qr_max_order_paise),
    paused_until: paused_until?.toISOString() ?? null,
    state,
  };
}

/** The phone's own orders and, once it has ordered, those of everyone at the table. */
export async function loadVisit(tx: Tx, guest: GuestAuth, branch: Branch): Promise<GuestVisit> {
  const visit = guest.table_session_id
    ? await tx
        .selectFrom('table_sessions')
        .where('id', '=', guest.table_session_id)
        .select(['id', 'status'])
        .executeTakeFirst()
    : undefined;
  // Cancelled: every order was refused and the table is free again. This phone may try again.
  const joined = visit?.status === 'cancelled' ? undefined : visit;

  const seat = joined
    ? await tx
        .selectFrom('table_session_tables')
        .where('session_id', '=', joined.id)
        .orderBy(sql`released_at is null`, 'desc')
        .orderBy(sql`table_id = ${guest.table_id}`, 'desc')
        .orderBy('attached_at')
        .select('table_id')
        .executeTakeFirst()
    : undefined;
  const table = await tx
    .selectFrom('dining_tables')
    .where('id', '=', seat?.table_id ?? guest.table_id)
    .select(['id', 'label'])
    .executeTakeFirstOrThrow();

  const rows = await tx
    .selectFrom('orders')
    .where((eb) =>
      eb.or([
        eb('guest_session_id', '=', guest.guest_session_id),
        ...(joined ? [eb('table_session_id', '=', joined.id)] : []),
      ]),
    )
    .orderBy('placed_at')
    .orderBy('order_no')
    .select('id')
    .execute();
  const orders = await loadOrders(
    tx,
    rows.map((o) => o.id),
  );
  const requests = await tx
    .selectFrom('service_requests')
    .where('resolved_at', 'is', null)
    .where((eb) =>
      eb.or([
        eb('guest_session_id', '=', guest.guest_session_id),
        ...(joined ? [eb('table_session_id', '=', joined.id)] : []),
      ]),
    )
    .select('kind')
    .distinct()
    .$narrowType<{ kind: ServiceKind }>()
    .execute();

  return {
    table: table.label,
    can_order: branch.state === 'open',
    status: joined ? (joined.status === 'open' || joined.status === 'billing' ? joined.status : 'closed') : null,
    orders: orders.map((order) => forGuest(order, guest.guest_session_id)),
    total_paise: orders.reduce((sum, o) => sum + (o.status === 'confirmed' ? o.total_paise : 0), 0),
    requests: requests.map((r) => r.kind),
  };
}
