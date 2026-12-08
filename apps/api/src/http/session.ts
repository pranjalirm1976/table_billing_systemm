import type { Permission } from '@pos/contracts';
import type { FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { type Tx, withResolvedTenant } from '../db/index.ts';
import type { Deps } from './context.ts';
import { COOKIES } from './cookies.ts';
import { AppError, notSignedIn } from './errors.ts';
import { sha256 } from './secrets.ts';

export const EMAIL_SESSION_DAYS = 30;
export const PIN_SESSION_HOURS = 16;

export type StaffAuth = {
  sessionId: string;
  restaurantId: string;
  staffId: string;
  displayName: string;
  deviceId: string | null;
  roleKey: string;
  roleName: string;
  maxDiscountBps: number;
  permissions: Set<Permission>;
  /** Branches this person may work in, already limited to the device's branch. */
  branchIds: Set<string>;
};

type Resolved = { session_id: string; restaurant_id: string; staff_id: string; device_id: string | null };

/** Turns the session cookie into a person and runs `work` inside their restaurant. */
export async function asStaff<T>(
  deps: Deps,
  request: FastifyRequest,
  work: (tx: Tx, auth: StaffAuth) => Promise<T>,
): Promise<T> {
  const token = request.cookies[COOKIES.session];
  if (!token) throw notSignedIn();
  const result = await withResolvedTenant(
    deps.db,
    async (tx) => (await sql<Resolved>`select * from app.resolve_staff_session(${sha256(token)})`.execute(tx)).rows[0],
    async (tx, session) => ({ value: await work(tx, await loadStaff(tx, session)) }),
  );
  if (!result) throw notSignedIn();
  return result.value;
}

async function loadStaff(tx: Tx, session: Resolved): Promise<StaffAuth> {
  const row = await tx
    .selectFrom('staff_members as s')
    .innerJoin('roles as r', 'r.id', 's.role_id')
    .where('s.id', '=', session.staff_id)
    .select([
      's.display_name',
      'r.key as role_key',
      'r.name as role_name',
      'r.max_discount_bps',
      sql<Permission[]>`array(
        select p.permission_key from app.role_permissions p where p.role_id = r.id)`.as('permissions'),
      // Owners work everywhere. A device never reaches beyond its own branch.
      sql<string[]>`array(
        select b.id from app.branches b
        where (r.key = 'owner' or exists (
                select 1 from app.staff_branches sb where sb.staff_id = s.id and sb.branch_id = b.id))
          and (${session.device_id}::uuid is null or b.id = (
                select d.branch_id from app.devices d where d.id = ${session.device_id}::uuid))
      )`.as('branch_ids'),
    ])
    .executeTakeFirstOrThrow();

  if (!session.device_id) {
    // Email sessions last 30 days from the last use; written at most once a day.
    await tx
      .updateTable('staff_sessions')
      .set({ expires_at: sql<Date>`now() + make_interval(days => ${EMAIL_SESSION_DAYS}::int)` })
      .where('id', '=', session.session_id)
      .where('expires_at', '<', sql<Date>`now() + make_interval(days => ${EMAIL_SESSION_DAYS - 1}::int)`)
      .execute();
  }

  return {
    sessionId: session.session_id,
    restaurantId: session.restaurant_id,
    staffId: session.staff_id,
    displayName: row.display_name,
    deviceId: session.device_id,
    roleKey: row.role_key,
    roleName: row.role_name,
    maxDiscountBps: row.max_discount_bps,
    permissions: new Set(row.permissions),
    branchIds: new Set(row.branch_ids),
  };
}

export function requirePermission(auth: StaffAuth, permission: Permission) {
  if (!auth.permissions.has(permission)) {
    throw new AppError(403, 'NOT_ALLOWED', 'Your role does not allow this.', { permission });
  }
}

/** A branch of another restaurant and one this person does not work at look the same. */
export function requireBranch(auth: StaffAuth, branchId: string) {
  if (!auth.branchIds.has(branchId)) throw new AppError(404, 'NOT_FOUND', 'This branch was not found.');
}
