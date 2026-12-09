// QR codes, and everything a guest's phone asks for.
import {
  type GuestHome,
  guestOrderBody,
  idParams,
  type QrOrdering,
  qrOrderingBody,
  qrParams,
  serviceRequestBody,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { type Tx, withResolvedTenant } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { COOKIES, setCookie } from '../../http/cookies.ts';
import { AppError, found } from '../../http/errors.ts';
import { guestRoute, publicRoute, staffRoute } from '../../http/routes.ts';
import { newQrToken } from '../../http/secrets.ts';
import { requireBranch } from '../../http/session.ts';
import { guestMenu, loadMenu } from '../menu/index.ts';
import { lockGuestTable, placeGuestOrder } from '../orders/index.ts';
import { type Branch, GUEST_HOURS, joinTable, loadBranch, loadVisit, type Scan } from './visit.ts';

export function guestRoutes(app: FastifyInstance, deps: Deps) {
  // ── Staff: settings and codes ─────────────────────────────────────────────

  staffRoute(app, deps, {
    method: 'GET',
    url: '/branches/:id/qr-ordering',
    access: 'any_staff',
    params: idParams,
    handler: async ({ tx, auth, params }): Promise<QrOrdering> => {
      requireBranch(auth, params.id);
      const { enabled, approval_mode, max_order_paise, paused_until, state } = await loadBranch(tx, params.id);
      const codes = auth.permissions.has('tables.manage')
        ? await tx
            .selectFrom('qr_codes as q')
            .innerJoin('dining_tables as t', 't.id', 'q.table_id')
            .where('q.branch_id', '=', params.id)
            .where('q.revoked_at', 'is', null)
            .where('t.deleted_at', 'is', null)
            .orderBy(sql`length(t.label)`)
            .orderBy('t.label')
            .select(['q.table_id', 't.label', 't.area_id', 'q.token'])
            .execute()
        : null;
      return {
        enabled,
        approval_mode,
        max_order_paise,
        paused_until,
        state,
        codes: codes?.map(({ token, ...code }) => ({ ...code, url: `${deps.config.GUEST_URL}/t/${token}` })) ?? null,
      };
    },
  });

  staffRoute(app, deps, {
    method: 'PUT',
    url: '/branches/:id/qr-ordering',
    access: 'tables.manage',
    params: idParams,
    body: qrOrderingBody,
    handler: async ({ tx, auth, params, body, audit, emit }) => {
      requireBranch(auth, params.id);
      const { enabled, approval_mode, max_order_paise, pause_minutes } = body;
      const before = await loadBranch(tx, params.id);
      if (enabled && before.state === 'plan') {
        throw new AppError(403, 'NOT_IN_PLAN', 'Your plan does not include QR ordering.');
      }
      await tx
        .updateTable('branches')
        .set({
          updated_at: sql<Date>`now()`,
          ...(enabled !== undefined && { qr_ordering_enabled: enabled }),
          ...(approval_mode !== undefined && { qr_approval_mode: approval_mode }),
          ...(max_order_paise !== undefined && { qr_max_order_paise: max_order_paise }),
          ...(pause_minutes !== undefined && {
            qr_paused_until: pause_minutes ? sql<Date>`now() + make_interval(mins => ${pause_minutes}::int)` : null,
          }),
        })
        .where('id', '=', params.id)
        .execute();
      const shown = (branch: Branch) => ({
        ordering: branch.enabled ? 'on' : 'off',
        accepted_by_staff: { approve_all: 'every order', approve_first: 'first order', auto: 'no order' }[
          branch.approval_mode
        ],
        ask_above: `₹${branch.max_order_paise / 100}`,
      });
      await audit({
        action: pause_minutes === undefined ? 'qr.changed' : pause_minutes ? 'qr.paused' : 'qr.resumed',
        entity_type: 'branch',
        entity_id: params.id,
        branch_id: params.id,
        before: shown(before),
        after: shown(await loadBranch(tx, params.id)),
      });
      emit(params.id, 'settings.changed', params.id);
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/tables/:id/qr-code/rotate',
    access: 'tables.manage',
    params: idParams,
    handler: async ({ tx, auth, params, audit, emit }) => {
      const row = await tx
        .selectFrom('dining_tables')
        .where('id', '=', params.id)
        .where('deleted_at', 'is', null)
        .select(['branch_id', 'label'])
        .forUpdate()
        .executeTakeFirst();
      const table = found(row, 'This table');
      requireBranch(auth, table.branch_id);
      await tx
        .updateTable('qr_codes')
        .set({ revoked_at: sql<Date>`now()` })
        .where('table_id', '=', params.id)
        .where('revoked_at', 'is', null)
        .execute();
      await tx
        .insertInto('qr_codes')
        .values({
          restaurant_id: auth.restaurantId,
          branch_id: table.branch_id,
          table_id: params.id,
          token: newQrToken(),
        })
        .execute();
      await audit({
        action: 'qr.replaced',
        entity_type: 'dining_table',
        entity_id: params.id,
        branch_id: table.branch_id,
        after: { table: table.label },
      });
      emit(table.branch_id, 'settings.changed', null);
    },
  });

  // ── Guest ─────────────────────────────────────────────────────────────────

  // One answer with everything the first screen shows, because guests are on mobile data.
  publicRoute(app, {
    method: 'POST',
    url: '/public/qr/:token/join',
    access: 'public',
    limit: { max: 60 }, // all phones on the restaurant's Wi-Fi share one address
    params: qrParams,
    handler: async ({ params, request, reply }): Promise<GuestHome> => {
      const joined = await withResolvedTenant(
        deps.db,
        async (tx) => (await sql<Scan>`select * from app.resolve_qr(${params.token})`.execute(tx)).rows[0],
        async (tx, scan) => {
          const { guest, token } = await joinTable(tx, scan, request.cookies[COOKIES.guest]);
          const branch = await loadBranch(tx, scan.branch_id);
          const home = {
            restaurant: branch.restaurant,
            tax_added: !branch.prices_include_tax && branch.scheme === 'regular' && branch.has_tax,
            menu: guestMenu(await loadMenu(tx, scan.branch_id, deps.images.url), branch.clock),
            visit: await loadVisit(tx, guest, branch),
          };
          return { token, home };
        },
      );
      if (!joined) throw new AppError(404, 'CODE_NOT_VALID', 'This code is no longer valid. Please ask our staff.');
      if (joined.token) setCookie(reply, deps.config, 'guest', joined.token, GUEST_HOURS * 3600);
      return joined.home;
    },
  });

  guestRoute(app, deps, {
    method: 'GET',
    url: '/public/menu',
    limit: 30,
    handler: async ({ tx, guest, reply }) => {
      reply.header('Cache-Control', 'private, no-cache');
      const { clock } = await loadBranch(tx, guest.branch_id);
      return guestMenu(await loadMenu(tx, guest.branch_id, deps.images.url), clock);
    },
  });

  guestRoute(app, deps, {
    method: 'GET',
    url: '/public/session',
    limit: 60,
    handler: async ({ tx, guest }) => loadVisit(tx, guest, await loadBranch(tx, guest.branch_id)),
  });

  guestRoute(app, deps, {
    method: 'POST',
    url: '/public/orders',
    limit: 20,
    body: guestOrderBody,
    handler: async ({ tx, guest, body, emit }) => {
      const order = await placeGuestOrder(tx, guest, body, {
        branch: () => openBranch(tx, guest.branch_id),
        menu: () => loadMenu(tx, guest.branch_id, deps.images.url),
      });
      // Its earlier visit ended without anything served: the phone's live stream moves along.
      if (order.leftVisitId) emit(guest.branch_id, 'guest.moved', guest.guest_session_id, order.leftVisitId);
      if (order.created) {
        const type = order.created === 'confirmed' ? 'order.confirmed' : 'order.placed';
        emit(guest.branch_id, type, order.id, order.visitId);
      }
      const branch = await loadBranch(tx, guest.branch_id);
      return {
        order_id: order.id,
        visit: await loadVisit(tx, { ...guest, table_session_id: order.visitId }, branch),
      };
    },
  });

  guestRoute(app, deps, {
    method: 'POST',
    url: '/public/service-requests',
    limit: 10,
    body: serviceRequestBody,
    handler: async ({ tx, guest, body, emit }) => {
      const branch = await openBranch(tx, guest.branch_id);
      const seat = await lockGuestTable(tx, guest);
      const tableId = seat.tableId;
      const visit = seat.visitId
        ? await tx
            .selectFrom('table_sessions')
            .where('id', '=', seat.visitId)
            .select(['id', 'status'])
            .forUpdate()
            .executeTakeFirst()
        : undefined;
      if (visit?.status === 'closed' || visit?.status === 'merged') {
        throw new AppError(409, 'SESSION_CLOSED', 'This visit has ended. Scan the code again.');
      }
      const visitId = visit && visit.status !== 'cancelled' ? visit.id : null;
      if (body.kind === 'request_bill' && !visitId) {
        throw new AppError(409, 'NOTHING_ORDERED', 'Nothing has been ordered from this phone yet.');
      }
      const request = await tx
        .insertInto('service_requests')
        .values({
          restaurant_id: guest.restaurant_id,
          branch_id: guest.branch_id,
          table_id: tableId,
          table_session_id: visitId,
          guest_session_id: guest.guest_session_id,
          kind: body.kind,
        })
        .onConflict((c) => c.columns(['table_id', 'kind']).where('resolved_at', 'is', null).doNothing())
        .returning('id')
        .executeTakeFirst();
      // Without a visit, the event still goes to this phone's stream, which follows its ended visit.
      if (request) emit(guest.branch_id, 'service.requested', request.id, visitId ?? seat.visitId);
      return loadVisit(tx, { ...guest, table_session_id: seat.visitId }, branch);
    },
  });
}

/** Refuses when nobody in the restaurant would see the order or the call. */
async function openBranch(tx: Tx, branchId: string): Promise<Branch> {
  const branch = await loadBranch(tx, branchId);
  if (branch.state !== 'open') throw new AppError(409, 'ORDERING_CLOSED', 'Please order with our staff.');
  return branch;
}
