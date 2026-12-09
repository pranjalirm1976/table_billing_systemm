import {
  areaBody,
  areaUpdateBody,
  type Floor,
  idParams,
  manualStatusBody,
  type ServiceKind,
  type TableStatus,
  tablesCreateBody,
  tableUpdateBody,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { fieldError, found, unique } from '../../http/errors.ts';
import { staffRoute } from '../../http/routes.ts';
import { newQrToken } from '../../http/secrets.ts';
import { requireBranch, type StaffAuth } from '../../http/session.ts';
import { lockTable, requireFree, visitRoutes } from './visits.ts';

export { callerRoutes, endVisit, liveTablesOf, liveVisitAt, lockVisits, openVisit, requireLive } from './visits.ts';

const LABEL_TAKEN = ['dining_tables_label_key', 'label', 'There is already a table with this name'] as const;
const AREA_TAKEN = ['floor_areas_branch_id_name_key', 'name', 'There is already an area with this name'] as const;

export function floorRoutes(app: FastifyInstance, deps: Deps) {
  staffRoute(app, deps, {
    method: 'GET',
    url: '/branches/:id/floor',
    access: 'any_staff',
    params: idParams,
    handler: async ({ tx, auth, params }): Promise<Floor> => {
      requireBranch(auth, params.id);
      const areas = await tx
        .selectFrom('floor_areas')
        .where('branch_id', '=', params.id)
        .orderBy('created_at')
        .select(['id', 'name'])
        .execute();
      const tables = await tx
        .selectFrom('v_table_status')
        .where('branch_id', '=', params.id)
        .orderBy(sql`length(label)`) // 2 before 10
        .orderBy('label')
        .select(['table_id', 'area_id', 'label', 'seats', 'status', 'session_id', 'opened_at', 'guest_count'])
        .$narrowType<{ table_id: string; label: string; seats: number; status: TableStatus }>()
        .execute();
      const visits = tables.flatMap((t) => t.session_id ?? []);
      const totals = visits.length
        ? await tx
            .selectFrom('v_session_running_total')
            .where('table_session_id', 'in', visits)
            .select(['table_session_id', 'items_total_paise'])
            .execute()
        : [];
      const waiting = await tx
        .selectFrom('orders as o')
        .innerJoin('order_items as i', 'i.order_id', 'o.id')
        .where('o.branch_id', '=', params.id)
        .where('o.status', '=', 'pending_approval')
        .groupBy('o.table_session_id')
        .select([
          'o.table_session_id',
          sql<string[]>`array_agg(distinct o.id)`.as('order_ids'),
          sql<string>`sum(i.quantity * (i.unit_price_paise + i.modifiers_paise))`.as('total_paise'),
        ])
        .execute();
      const requests = await tx
        .selectFrom('service_requests')
        .where('branch_id', '=', params.id)
        .where('resolved_at', 'is', null)
        .orderBy('created_at')
        .select(['id', 'kind', 'table_id'])
        .$narrowType<{ kind: ServiceKind }>()
        .execute();
      const totalOf = new Map(totals.map((t) => [t.table_session_id, Number(t.items_total_paise)]));
      const waitingOf = new Map(
        waiting.map((w) => [w.table_session_id, { order_ids: w.order_ids, total_paise: Number(w.total_paise) }]),
      );
      const requestsOf = Map.groupBy(requests, (r) => r.table_id);
      return {
        areas,
        tables: tables.map(({ table_id, session_id, opened_at, guest_count, ...table }) => ({
          ...table,
          id: table_id,
          session:
            session_id && opened_at
              ? {
                  id: session_id,
                  opened_at: opened_at.toISOString(),
                  guest_count,
                  total_paise: totalOf.get(session_id) ?? 0,
                }
              : null,
          waiting: (session_id && waitingOf.get(session_id)) || null,
          requests: (requestsOf.get(table_id) ?? []).map(({ id, kind }) => ({ id, kind })),
        })),
      };
    },
  });

  // ── Areas and tables ──────────────────────────────────────────────────────

  staffRoute(app, deps, {
    method: 'POST',
    url: '/areas',
    access: 'tables.manage',
    body: areaBody,
    handler: async ({ tx, auth, body, emit }) => {
      requireBranch(auth, body.branch_id);
      const area = await unique(
        ...AREA_TAKEN,
        tx
          .insertInto('floor_areas')
          .values({ ...body, restaurant_id: auth.restaurantId })
          .returning(['id', 'name'])
          .executeTakeFirstOrThrow(),
      );
      emit(body.branch_id, 'tables.changed', null);
      return { area };
    },
  });

  staffRoute(app, deps, {
    method: 'PATCH',
    url: '/areas/:id',
    access: 'tables.manage',
    params: idParams,
    body: areaUpdateBody,
    handler: async ({ tx, auth, params, body, emit }) => {
      const area = await lockArea(tx, auth, params.id);
      await unique(...AREA_TAKEN, tx.updateTable('floor_areas').set(body).where('id', '=', params.id).execute());
      emit(area.branch_id, 'tables.changed', null);
    },
  });

  staffRoute(app, deps, {
    method: 'DELETE',
    url: '/areas/:id',
    access: 'tables.manage',
    params: idParams,
    handler: async ({ tx, auth, params, emit }) => {
      const area = await lockArea(tx, auth, params.id);
      // Its tables stay, without an area.
      await tx.updateTable('dining_tables').set({ area_id: null }).where('area_id', '=', params.id).execute();
      await tx.deleteFrom('floor_areas').where('id', '=', params.id).execute();
      emit(area.branch_id, 'tables.changed', null);
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/tables',
    access: 'tables.manage',
    body: tablesCreateBody,
    handler: async ({ tx, auth, body, audit, emit }) => {
      requireBranch(auth, body.branch_id);
      if (body.area_id) await requireAreaOf(tx, body.area_id, body.branch_id);
      const taken = await tx
        .selectFrom('dining_tables')
        .where('branch_id', '=', body.branch_id)
        .where('deleted_at', 'is', null)
        .where('label', 'in', body.labels)
        .select('label')
        .execute();
      if (taken.length || new Set(body.labels).size !== body.labels.length) {
        const message = taken.length
          ? `These tables already exist: ${taken.map((t) => t.label).join(', ')}`
          : 'A table name is used twice';
        throw fieldError('labels', message, 'ALREADY_EXISTS');
      }
      const added = await unique(
        ...LABEL_TAKEN,
        tx
          .insertInto('dining_tables')
          .values(
            body.labels.map((label) => ({
              restaurant_id: auth.restaurantId,
              branch_id: body.branch_id,
              area_id: body.area_id,
              seats: body.seats,
              label,
            })),
          )
          .returning('id')
          .execute(),
      );
      await tx
        .insertInto('qr_codes')
        .values(
          added.map(({ id }) => ({
            restaurant_id: auth.restaurantId,
            branch_id: body.branch_id,
            table_id: id,
            token: newQrToken(),
          })),
        )
        .execute();
      await audit({
        action: 'tables.added',
        entity_type: 'dining_table',
        branch_id: body.branch_id,
        after: { tables: body.labels.join(', ') },
      });
      emit(body.branch_id, 'tables.changed', null);
    },
  });

  staffRoute(app, deps, {
    method: 'PATCH',
    url: '/tables/:id',
    access: 'tables.manage',
    params: idParams,
    body: tableUpdateBody,
    handler: async ({ tx, auth, params, body, audit, emit }) => {
      const before = await lockTable(tx, auth, params.id);
      if (body.area_id) await requireAreaOf(tx, body.area_id, before.branch_id);
      if (Object.keys(body).length) {
        await unique(...LABEL_TAKEN, tx.updateTable('dining_tables').set(body).where('id', '=', params.id).execute());
      }
      await audit({
        action: 'table.changed',
        entity_type: 'dining_table',
        entity_id: params.id,
        branch_id: before.branch_id,
        before: { table: before.label, seats: before.seats },
        after: { table: body.label ?? before.label, seats: body.seats ?? before.seats },
      });
      emit(before.branch_id, 'tables.changed', params.id);
    },
  });

  staffRoute(app, deps, {
    method: 'DELETE',
    url: '/tables/:id',
    access: 'tables.manage',
    params: idParams,
    handler: async ({ tx, auth, params, audit, emit }) => {
      const table = await lockTable(tx, auth, params.id);
      await requireFree(tx, params.id, table.label);
      await tx.updateTable('dining_tables').set({ deleted_at: sql<Date>`now()` }).where('id', '=', params.id).execute();
      await audit({
        action: 'table.removed',
        entity_type: 'dining_table',
        entity_id: params.id,
        branch_id: table.branch_id,
        before: { table: table.label },
      });
      emit(table.branch_id, 'tables.changed', params.id);
    },
  });

  // ── Service ───────────────────────────────────────────────────────────────

  staffRoute(app, deps, {
    method: 'PUT',
    url: '/tables/:id/manual-status',
    access: 'tables.operate',
    params: idParams,
    body: manualStatusBody,
    handler: async ({ tx, auth, params, body, emit }) => {
      const table = await lockTable(tx, auth, params.id);
      await requireFree(tx, params.id, table.label);
      await tx.updateTable('dining_tables').set({ manual_status: body.status }).where('id', '=', params.id).execute();
      emit(table.branch_id, 'table.status_changed', params.id);
    },
  });

  visitRoutes(app, deps);
}

async function lockArea(tx: Tx, auth: StaffAuth, id: string) {
  const row = await tx
    .selectFrom('floor_areas')
    .where('id', '=', id)
    .select('branch_id')
    .forUpdate()
    .executeTakeFirst();
  const area = found(row, 'This area');
  requireBranch(auth, area.branch_id);
  return area;
}

async function requireAreaOf(tx: Tx, id: string, branchId: string) {
  const area = await tx
    .selectFrom('floor_areas')
    .where('id', '=', id)
    .where('branch_id', '=', branchId)
    .select('id')
    .executeTakeFirst();
  found(area, 'This area');
}
