import {
  idParams,
  type Permission,
  type Role,
  type StaffMember,
  staffCreateBody,
  staffPinBody,
  staffUpdateBody,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError, found } from '../../http/errors.ts';
import { staffRoute } from '../../http/routes.ts';
import { hashPin } from '../../http/secrets.ts';
import { requireBranch, type StaffAuth } from '../../http/session.ts';
import { revokeSessions } from './sign-in.ts';

export function staffRoutes(app: FastifyInstance, deps: Deps) {
  staffRoute(app, deps, {
    method: 'GET',
    url: '/roles',
    access: 'staff.manage',
    handler: async ({ tx, auth }) => ({ roles: await loadRoles(tx, auth) }),
  });

  staffRoute(app, deps, {
    method: 'GET',
    url: '/staff',
    access: 'staff.manage',
    handler: async ({ tx }) => ({ staff: await loadStaffList(tx) }),
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/staff',
    access: 'staff.manage',
    body: staffCreateBody,
    status: 201,
    handler: async ({ tx, auth, body, audit }) => {
      const role = await requireAssignable(tx, auth, body.role_id);
      if (body.email) await requireNewEmail(tx, body.email);
      const { id } = await tx
        .insertInto('staff_members')
        .values({
          restaurant_id: auth.restaurantId,
          role_id: role.id,
          display_name: body.display_name,
          phone: body.phone ?? null,
          invited_email: body.email ?? null,
          status: body.email ? 'invited' : 'active',
          pin_hash: body.pin ? await hashPin(body.pin, deps.config.PIN_PEPPER) : null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await setBranches(tx, auth, id, body.branch_ids);
      await audit({
        action: 'staff.added',
        entity_type: 'staff_member',
        entity_id: id,
        after: { name: body.display_name, role: role.key, email: body.email },
      });
      return { staff: await loadOne(tx, id) };
    },
  });

  staffRoute(app, deps, {
    method: 'PATCH',
    url: '/staff/:id',
    access: 'staff.manage',
    params: idParams,
    body: staffUpdateBody,
    handler: async ({ tx, auth, params, body, audit }) => {
      // Changes to who owns the restaurant wait for each other, so two owners cannot
      // remove one another at the same moment.
      await tx.selectFrom('roles').where('key', '=', 'owner').select('id').forUpdate().execute();
      const before = await loadOne(tx, params.id);
      await requireAssignable(tx, auth, before.role_id);
      if (body.role_id) await requireAssignable(tx, auth, body.role_id);
      if (params.id === auth.staffId && (body.role_id || body.status)) {
        throw new AppError(409, 'NOT_YOURSELF', 'Someone else has to change your own role or access.');
      }
      if (before.status === 'invited' && body.status === 'active') {
        throw new AppError(409, 'STILL_INVITED', 'This person becomes active by signing up with the invited email.');
      }

      const { branch_ids, ...fields } = body;
      if (Object.keys(fields).length) {
        await tx.updateTable('staff_members').set(fields).where('id', '=', params.id).execute();
      }
      if (branch_ids) await setBranches(tx, auth, params.id, branch_ids);
      await requireAnOwner(tx);
      // New rights apply from a fresh login, on every device.
      if (body.role_id || body.status === 'disabled' || branch_ids) await revokeSessions(tx, params.id);

      const after = await loadOne(tx, params.id);
      await audit({ action: 'staff.changed', entity_type: 'staff_member', entity_id: params.id, before, after });
      return { staff: after };
    },
  });

  staffRoute(app, deps, {
    method: 'PUT',
    url: '/staff/:id/pin',
    access: 'any_staff',
    params: idParams,
    body: staffPinBody,
    handler: async ({ tx, auth, params, body, audit }) => {
      const staff = await loadOne(tx, params.id);
      if (params.id !== auth.staffId) {
        if (!auth.permissions.has('staff.manage')) {
          throw new AppError(403, 'NOT_ALLOWED', 'Your role does not allow this.', { permission: 'staff.manage' });
        }
        await requireAssignable(tx, auth, staff.role_id);
      }
      await tx
        .updateTable('staff_members')
        .set({
          pin_hash: await hashPin(body.pin, deps.config.PIN_PEPPER),
          pin_failed_count: 0,
          pin_locked_until: null,
        })
        .where('id', '=', params.id)
        .execute();
      if (params.id !== auth.staffId) await revokeSessions(tx, params.id);
      await audit({
        action: 'staff.pin_changed',
        entity_type: 'staff_member',
        entity_id: params.id,
        after: { name: staff.display_name },
      });
    },
  });
}

// ── Reading ─────────────────────────────────────────────────────────────────

const staffQuery = (tx: Tx) =>
  tx
    .selectFrom('staff_members as s')
    .innerJoin('roles as r', 'r.id', 's.role_id')
    .leftJoin('users as u', 'u.id', 's.user_id')
    .select([
      's.id',
      's.display_name',
      's.phone',
      's.role_id',
      'r.name as role_name',
      's.status',
      sql<string | null>`coalesce(u.email, s.invited_email)`.as('email'),
      sql<boolean>`s.pin_hash is not null`.as('has_pin'),
      sql<string[]>`array(select sb.branch_id from app.staff_branches sb where sb.staff_id = s.id)`.as('branch_ids'),
    ]);

const loadStaffList = (tx: Tx): Promise<StaffMember[]> =>
  staffQuery(tx).orderBy(sql`s.status = 'disabled'`).orderBy('s.display_name').execute();

async function loadOne(tx: Tx, id: string): Promise<StaffMember> {
  return found(await staffQuery(tx).where('s.id', '=', id).executeTakeFirst(), 'This person');
}

async function loadRoles(tx: Tx, auth: StaffAuth): Promise<Role[]> {
  const roles = await tx
    .selectFrom('roles as r')
    .orderBy('r.max_discount_bps', 'desc')
    .orderBy('r.name')
    .select([
      'r.id',
      'r.key',
      'r.name',
      'r.max_discount_bps',
      sql<Permission[]>`array(
        select p.permission_key from app.role_permissions p where p.role_id = r.id order by 1)`.as('permissions'),
    ])
    .execute();
  return roles.map((role) => ({
    ...role,
    can_assign: role.max_discount_bps <= auth.maxDiscountBps && role.permissions.every((p) => auth.permissions.has(p)),
  }));
}

// ── Rules ───────────────────────────────────────────────────────────────────

/** Nobody can hand out, or change a person who holds, more rights than they have. */
async function requireAssignable(tx: Tx, auth: StaffAuth, roleId: string): Promise<Role> {
  const role = found(
    (await loadRoles(tx, auth)).find((r) => r.id === roleId),
    'This role',
  );
  if (!role.can_assign) {
    throw new AppError(403, 'ROLE_TOO_HIGH', `Only someone with at least the rights of "${role.name}" can do this.`);
  }
  return role;
}

async function requireAnOwner(tx: Tx) {
  const owner = await tx
    .selectFrom('staff_members as s')
    .innerJoin('roles as r', 'r.id', 's.role_id')
    .where('r.key', '=', 'owner')
    .where('s.status', '=', 'active')
    .where('s.user_id', 'is not', null)
    .select('s.id')
    .executeTakeFirst();
  if (!owner) throw new AppError(409, 'LAST_OWNER', 'A restaurant needs at least one owner with an email login.');
}

async function requireNewEmail(tx: Tx, email: string) {
  const existing = (await loadStaffList(tx)).find((s) => s.email === email);
  if (existing) {
    throw new AppError(409, 'EMAIL_IN_USE', `${existing.display_name} already uses this email address.`);
  }
}

/** Replaces the branches this manager is responsible for and leaves the others alone. */
async function setBranches(tx: Tx, auth: StaffAuth, staffId: string, branchIds: string[]) {
  for (const id of branchIds) requireBranch(auth, id);
  if (auth.branchIds.size) {
    await tx
      .deleteFrom('staff_branches')
      .where('staff_id', '=', staffId)
      .where('branch_id', 'in', [...auth.branchIds])
      .execute();
  }
  if (branchIds.length) {
    await tx
      .insertInto('staff_branches')
      .values(
        [...new Set(branchIds)].map((branch_id) => ({
          restaurant_id: auth.restaurantId,
          staff_id: staffId,
          branch_id,
        })),
      )
      .execute();
  }
}
