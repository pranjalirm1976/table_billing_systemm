import { auditQuery } from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { staffRoute } from '../../http/routes.ts';

export type AuditInput = {
  actor_type: 'staff' | 'guest' | 'system' | 'platform';
  actor_id?: string | null;
  device_id?: string | null;
  branch_id?: string | null;
  /** Needed only outside a restaurant's own transaction, that is for Super Admin. */
  restaurant_id?: string;
  action: string;
  entity_type: string;
  entity_id?: string | null;
  before?: object | null;
  after?: object | null;
  reason?: string | null;
  ip?: string | null;
};

/** Never pass secrets, PINs or passwords in `before` and `after`. */
export async function writeAudit(tx: Tx, entry: AuditInput) {
  await tx
    .insertInto('audit_logs')
    .values({
      ...entry,
      restaurant_id: entry.restaurant_id ?? sql<string>`app.current_restaurant_id()`,
      before: entry.before ? JSON.stringify(entry.before) : null,
      after: entry.after ? JSON.stringify(entry.after) : null,
    })
    .execute();
}

export function auditRoutes(app: FastifyInstance, deps: Deps) {
  staffRoute(app, deps, {
    method: 'GET',
    url: '/audit-logs',
    access: 'reports.view',
    query: auditQuery,
    handler: async ({ tx, query }) => {
      let rows = tx
        .selectFrom('audit_logs as a')
        .leftJoin('staff_members as s', 's.id', 'a.actor_id')
        .orderBy('a.id', 'desc')
        .limit(query.limit)
        .select([
          'a.id',
          'a.created_at',
          'a.actor_type',
          's.display_name as actor_name',
          'a.action',
          'a.entity_type',
          'a.before',
          'a.after',
          'a.reason',
        ]);
      if (query.before) rows = rows.where('a.id', '<', query.before);
      return { entries: await rows.execute() };
    },
  });
}
