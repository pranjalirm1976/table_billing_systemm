// A party's visit: seating, moving, joining tables, closing. docs/architecture/05, section 5.5.
import { idParams, mergeBody, releaseBody, seatBody, sessionUpdateBody, transferBody } from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError, found } from '../../http/errors.ts';
import { staffRoute } from '../../http/routes.ts';
import { requireBranch, type StaffAuth } from '../../http/session.ts';

export function visitRoutes(app: FastifyInstance, deps: Deps) {
  staffRoute(app, deps, {
    method: 'POST',
    url: '/tables/:id/sessions',
    access: 'tables.operate',
    params: idParams,
    body: seatBody,
    handler: async ({ tx, auth, params, body, emit }) => {
      const { tables } = await lockVisits(tx, auth, [], [params.id]);
      const table = liveTable(tables, params.id);
      await requireFree(tx, params.id, table.label);
      const session = await openVisit(tx, {
        restaurant_id: auth.restaurantId,
        branch_id: table.branch_id,
        table_id: params.id,
        opened_via: 'staff',
        opened_by_staff_id: auth.staffId,
        guest_count: body.guest_count,
      });
      emit(table.branch_id, 'session.opened', session.id);
      return { session };
    },
  });

  staffRoute(app, deps, {
    method: 'PATCH',
    url: '/sessions/:id',
    access: 'tables.operate',
    params: idParams,
    body: sessionUpdateBody,
    handler: async ({ tx, auth, params, body, emit }) => {
      const visit = requireLive((await lockVisits(tx, auth, [params.id])).visits.get(params.id));
      await tx.updateTable('table_sessions').set(body).where('id', '=', params.id).execute();
      emit(visit.branch_id, 'session.changed', params.id, params.id);
    },
  });

  // Phase 6 adds bills, and with them: refused while something is unpaid.
  staffRoute(app, deps, {
    method: 'POST',
    url: '/sessions/:id/close',
    access: 'tables.operate',
    params: idParams,
    handler: async ({ tx, auth, params, emit }) => {
      const visit = requireLive((await lockVisits(tx, auth, [params.id])).visits.get(params.id));
      const orders = await tx
        .selectFrom('orders')
        .where('table_session_id', '=', params.id)
        .where('status', 'in', ['pending_approval', 'confirmed'])
        .select('status')
        .execute();
      if (orders.some((o) => o.status === 'pending_approval')) {
        throw new AppError(409, 'ORDERS_WAITING', 'Accept or reject the waiting orders first.');
      }
      // Nothing was served: reports should not count it as a visit.
      const calls = await endVisit(tx, params.id, orders.length ? 'closed' : 'cancelled', auth.staffId);
      emit(visit.branch_id, 'session.closed', params.id, params.id);
      for (const call of calls) emit(visit.branch_id, 'service.resolved', call.id, call.visitId);
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/sessions/:id/transfer',
    access: 'tables.operate',
    params: idParams,
    body: transferBody,
    handler: async ({ tx, auth, params, body, audit, emit }) => {
      const { visits, tables } = await lockVisits(tx, auth, [params.id], [body.to_table_id]);
      const visit = requireLive(visits.get(params.id));
      const to = liveTable(tables, body.to_table_id);
      requireBranch(auth, to.branch_id);
      if (to.branch_id !== visit.branch_id) throw noTable();
      const own = await liveTablesOf(tx, params.id);
      const fromId = body.from_table_id ?? (own.length === 1 ? own[0] : null);
      if (!fromId)
        throw new AppError(400, 'CHOOSE_TABLE', 'This party sits at several tables. Choose which one moves.');
      if (!own.includes(fromId)) throw tableChanged();
      if (fromId === body.to_table_id) return;
      await requireFree(tx, body.to_table_id, to.label);

      await releaseTable(tx, params.id, fromId);
      await attachTable(tx, auth.restaurantId, params.id, body.to_table_id);
      const calls = await moveRequests(tx, fromId, body.to_table_id, auth.staffId);
      for (const call of calls) emit(visit.branch_id, 'service.resolved', call.id, call.visitId);
      await audit({
        action: 'visit.moved',
        entity_type: 'table_session',
        entity_id: params.id,
        branch_id: visit.branch_id,
        before: { table: tables.get(fromId)?.label },
        after: { table: to.label },
      });
      emit(visit.branch_id, 'session.moved', params.id, params.id);
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/sessions/:id/merge',
    access: 'tables.operate',
    params: idParams,
    body: mergeBody,
    handler: async ({ tx, auth, params, body, audit, emit }) => {
      const ids = body.session_id ? [params.id, body.session_id] : [params.id];
      const { visits, tables } = await lockVisits(tx, auth, ids, [body.table_id]);
      const visit = requireLive(visits.get(params.id));
      const table = liveTable(tables, body.table_id);
      if (table.branch_id !== visit.branch_id) throw noTable();
      const now = await liveVisitAt(tx, body.table_id);
      if (now === params.id) throw new AppError(409, 'SAME_VISIT', `Table ${table.label} is already with this party.`);
      // What the waiter saw is what gets joined, or nothing.
      if (now !== body.session_id) throw tableChanged();
      const labels = async () => (await tableLabels(tx, params.id)).join(' + ');

      if (!now) {
        await attachTable(tx, auth.restaurantId, params.id, body.table_id);
        await audit({
          action: 'visit.joined',
          entity_type: 'table_session',
          entity_id: params.id,
          branch_id: visit.branch_id,
          after: { tables: await labels() },
        });
        emit(visit.branch_id, 'session.changed', params.id, params.id);
        return;
      }

      const other = requireLive(visits.get(now));
      if (visit.status === 'billing' || other.status === 'billing') {
        throw new AppError(409, 'BILL_IN_PROGRESS', 'A bill is being prepared for one of these tables.');
      }
      const before = await labels();
      // Everything of the other party moves over; its visit stays as a record that points here.
      await tx.updateTable('orders').set({ table_session_id: params.id }).where('table_session_id', '=', now).execute();
      await tx
        .updateTable('guest_sessions')
        .set({ table_session_id: params.id })
        .where('table_session_id', '=', now)
        .execute();
      await tx
        .updateTable('service_requests')
        .set({ table_session_id: params.id })
        .where('table_session_id', '=', now)
        .execute();
      for (const tableId of await liveTablesOf(tx, now)) {
        await releaseTable(tx, now, tableId);
        await attachTable(tx, auth.restaurantId, params.id, tableId);
      }
      await tx
        .updateTable('table_sessions')
        .set({
          guest_count:
            visit.guest_count === null && other.guest_count === null
              ? null
              : (visit.guest_count ?? 0) + (other.guest_count ?? 0),
          opened_at: new Date(Math.min(visit.opened_at.getTime(), other.opened_at.getTime())), // the first arrival
        })
        .where('id', '=', params.id)
        .execute();
      await tx
        .updateTable('table_sessions')
        .set({
          status: 'merged',
          merged_into_id: params.id,
          closed_at: sql<Date>`now()`,
          closed_by_staff_id: auth.staffId,
        })
        .where('id', '=', now)
        .execute();
      await audit({
        action: 'visit.joined',
        entity_type: 'table_session',
        entity_id: params.id,
        branch_id: visit.branch_id,
        before: { tables: before },
        after: { tables: await labels() },
      });
      emit(visit.branch_id, 'session.merged', params.id, params.id);
      // The other party's phones hear it too, and then follow the new visit.
      emit(visit.branch_id, 'session.merged', params.id, now);
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/sessions/:id/release',
    access: 'tables.operate',
    params: idParams,
    body: releaseBody,
    handler: async ({ tx, auth, params, body, emit }) => {
      const visit = requireLive((await lockVisits(tx, auth, [params.id])).visits.get(params.id));
      const own = await liveTablesOf(tx, params.id);
      if (!own.includes(body.table_id)) throw tableChanged();
      const stays = own.find((id) => id !== body.table_id);
      if (!stays) throw new AppError(409, 'LAST_TABLE', 'This is the party’s only table. Close the visit instead.');
      await releaseTable(tx, params.id, body.table_id);
      const calls = await moveRequests(tx, body.table_id, stays, auth.staffId);
      emit(visit.branch_id, 'session.changed', params.id, params.id);
      for (const call of calls) emit(visit.branch_id, 'service.resolved', call.id, call.visitId);
    },
  });
}

// ── Locking ─────────────────────────────────────────────────────────────────

type LockedTable = { branch_id: string; label: string; deleted: boolean };
type LockedVisit = {
  id: string;
  branch_id: string;
  status: 'open' | 'billing' | 'closed' | 'cancelled' | 'merged';
  guest_count: number | null;
  opened_at: Date;
  merged_into_id: string | null;
};

/**
 * Locks the tables of these visits and `tableIds`, then the visits. Always tables before
 * visits, each in id order, so two waiters never wait for each other. A visit can only
 * gain or lose a table while all its tables are locked, so once a re-read finds nothing
 * new, the set is final.
 */
export async function lockVisits(tx: Tx, auth: StaffAuth, ids: string[], tableIds: string[] = []) {
  const tables = new Map<string, LockedTable>();
  for (let round = new Set(tableIds); ; ) {
    if (ids.length) {
      for (const row of await tx
        .selectFrom('table_session_tables')
        .where('session_id', 'in', ids)
        .where('released_at', 'is', null)
        .select('table_id')
        .execute()) {
        round.add(row.table_id);
      }
    }
    const want = [...round].filter((id) => !tables.has(id)).sort();
    if (!want.length) break;
    const rows = await tx
      .selectFrom('dining_tables')
      .where('id', 'in', want)
      .orderBy('id')
      .select(['id', 'branch_id', 'label', sql<boolean>`deleted_at is not null`.as('deleted')])
      .forUpdate()
      .execute();
    for (const { id, ...table } of rows) {
      requireBranch(auth, table.branch_id);
      tables.set(id, table);
    }
    if (rows.length < want.length) throw noTable();
    round = new Set();
  }
  const rows = ids.length
    ? await tx
        .selectFrom('table_sessions')
        .where('id', 'in', ids)
        .orderBy('id')
        .select(['id', 'branch_id', 'status', 'guest_count', 'opened_at', 'merged_into_id'])
        .forUpdate()
        .execute()
    : [];
  for (const row of rows) requireBranch(auth, row.branch_id);
  return { visits: new Map<string, LockedVisit>(rows.map((row) => [row.id, row])), tables };
}

export function requireLive(visit: LockedVisit | undefined) {
  const live = found(visit, 'This visit');
  if (live.status === 'merged') {
    throw new AppError(409, 'SESSION_CLOSED', 'This party has been joined with another table.', {
      merged_into_id: live.merged_into_id,
    });
  }
  if (live.status !== 'open' && live.status !== 'billing') {
    throw new AppError(409, 'SESSION_CLOSED', 'This visit has already ended.');
  }
  return live;
}

function liveTable(tables: Map<string, LockedTable>, id: string) {
  const table = tables.get(id);
  if (!table || table.deleted) throw noTable();
  return table;
}

const noTable = () => new AppError(404, 'NOT_FOUND', 'This table was not found.');

const tableChanged = () =>
  new AppError(409, 'TABLE_CHANGED', 'Someone changed this table a moment ago. Check it and try again.');

// ── Building blocks ─────────────────────────────────────────────────────────

type NewVisit = {
  restaurant_id: string;
  branch_id: string;
  table_id: string;
  opened_via: 'qr' | 'staff';
  opened_by_staff_id: string | null;
  guest_count: number | null;
};

/** The table must be locked and free. A unique index refuses a second visit in any case. */
export async function openVisit(tx: Tx, { table_id, ...visit }: NewVisit) {
  const session = await tx
    .insertInto('table_sessions')
    .values({
      ...visit,
      business_date: sql<string>`(
        select app.business_date(now(), b.timezone, b.business_day_start)
        from app.branches b where b.id = ${visit.branch_id})`,
    })
    .returning(['id', 'opened_at', 'guest_count'])
    .executeTakeFirstOrThrow();
  // A guest's scan does not prove that the reserved party has arrived; staff do.
  await attachTable(tx, visit.restaurant_id, session.id, table_id, visit.opened_via === 'staff');
  return session;
}

/**
 * Frees the tables and ends what their guests still asked for. The visit must be locked.
 * Returns the calls that no visit's event reaches, for `service.resolved`.
 */
export async function endVisit(tx: Tx, id: string, status: 'closed' | 'cancelled', staffId: string) {
  const ended = await tx
    .updateTable('service_requests')
    .set({ resolved_at: sql<Date>`now()`, resolved_by_staff_id: staffId })
    .where('resolved_at', 'is', null)
    .where('table_id', 'in', (eb) =>
      eb
        .selectFrom('table_session_tables')
        .where('session_id', '=', id)
        .where('released_at', 'is', null)
        .select('table_id'),
    )
    .returning(['id', 'table_session_id', 'guest_session_id'])
    .execute();
  await tx
    .updateTable('table_session_tables')
    .set({ released_at: sql<Date>`now()` })
    .where('session_id', '=', id)
    .where('released_at', 'is', null)
    .execute();
  await tx
    .updateTable('table_sessions')
    .set({ status, closed_at: sql<Date>`now()`, closed_by_staff_id: staffId })
    .where('id', '=', id)
    .execute();
  return callerRoutes(
    tx,
    ended.filter((r) => r.table_session_id !== id),
  );
}

type Request = { id: string; table_session_id: string | null; guest_session_id: string | null };
export type Route = { id: string; visitId: string | null };

/**
 * Where to send news of these calls. A call made after the phone's visit ended has no
 * visit of its own; the phone's stream follows the visit it last belonged to.
 */
export async function callerRoutes(tx: Tx, requests: Request[]): Promise<Route[]> {
  const phones = requests.flatMap((r) => (!r.table_session_id && r.guest_session_id ? [r.guest_session_id] : []));
  const visits = new Map(
    phones.length
      ? (
          await tx.selectFrom('guest_sessions').where('id', 'in', phones).select(['id', 'table_session_id']).execute()
        ).map((g) => [g.id, g.table_session_id])
      : [],
  );
  return requests.map((r) => ({
    id: r.id,
    visitId: r.table_session_id ?? (r.guest_session_id && visits.get(r.guest_session_id)) ?? null,
  }));
}

/** Staff put a party there: a reservation or cleaning mark on that table is over. */
async function attachTable(tx: Tx, restaurantId: string, sessionId: string, tableId: string, byStaff = true) {
  await tx
    .insertInto('table_session_tables')
    .values({ restaurant_id: restaurantId, session_id: sessionId, table_id: tableId })
    .execute();
  if (byStaff) {
    await tx.updateTable('dining_tables').set({ manual_status: 'none' }).where('id', '=', tableId).execute();
  }
}

const releaseTable = (tx: Tx, sessionId: string, tableId: string) =>
  tx
    .updateTable('table_session_tables')
    .set({ released_at: sql<Date>`now()` })
    .where('session_id', '=', sessionId)
    .where('table_id', '=', tableId)
    .where('released_at', 'is', null)
    .execute();

/**
 * Open calls follow the party. One that is already open at the new table makes it a duplicate.
 * Returns the duplicates, for `service.resolved`.
 */
async function moveRequests(tx: Tx, from: string, to: string, staffId: string) {
  const ended = await tx
    .updateTable('service_requests')
    .set({ resolved_at: sql<Date>`now()`, resolved_by_staff_id: staffId })
    .where('table_id', '=', from)
    .where('resolved_at', 'is', null)
    .where('kind', 'in', (eb) =>
      eb.selectFrom('service_requests').where('table_id', '=', to).where('resolved_at', 'is', null).select('kind'),
    )
    .returning(['id', 'table_session_id', 'guest_session_id'])
    .execute();
  await tx
    .updateTable('service_requests')
    .set({ table_id: to })
    .where('table_id', '=', from)
    .where('resolved_at', 'is', null)
    .execute();
  return callerRoutes(tx, ended);
}

export async function liveTablesOf(tx: Tx, sessionId: string) {
  const rows = await tx
    .selectFrom('table_session_tables')
    .where('session_id', '=', sessionId)
    .where('released_at', 'is', null)
    .orderBy('attached_at')
    .select('table_id')
    .execute();
  return rows.map((row) => row.table_id);
}

/** In the order the floor shows them: 2 before 10. */
async function tableLabels(tx: Tx, sessionId: string) {
  const rows = await tx
    .selectFrom('table_session_tables as st')
    .innerJoin('dining_tables as t', 't.id', 'st.table_id')
    .where('st.session_id', '=', sessionId)
    .where('st.released_at', 'is', null)
    .orderBy(sql`length(t.label)`)
    .orderBy('t.label')
    .select('t.label')
    .execute();
  return rows.map((row) => row.label);
}

export async function liveVisitAt(tx: Tx, tableId: string) {
  const row = await tx
    .selectFrom('table_session_tables')
    .where('table_id', '=', tableId)
    .where('released_at', 'is', null)
    .select('session_id')
    .executeTakeFirst();
  return row?.session_id ?? null;
}

export async function requireFree(tx: Tx, tableId: string, label: string) {
  if (await liveVisitAt(tx, tableId))
    throw new AppError(409, 'TABLE_OCCUPIED', `Guests are sitting at table ${label}.`);
}

/** Everything that happens to a table goes through this lock, so two waiters take turns. */
export async function lockTable(tx: Tx, auth: StaffAuth, id: string) {
  const row = await tx
    .selectFrom('dining_tables')
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .select(['branch_id', 'label', 'seats'])
    .forUpdate()
    .executeTakeFirst();
  const table = found(row, 'This table');
  requireBranch(auth, table.branch_id);
  return table;
}
