import {
  branchUpdateBody,
  idParams,
  type Me,
  type restaurantDraft,
  restaurantUpdateBody,
  taxRegistrationBody,
  UTGST_STATES,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { z } from 'zod';
import { type Database, type Tx, withTenant } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError, found } from '../../http/errors.ts';
import { staffRoute } from '../../http/routes.ts';
import { newToken } from '../../http/secrets.ts';
import { requireBranch } from '../../http/session.ts';
import { writeAudit } from '../audit/index.ts';

/**
 * Everything a new restaurant needs, in one transaction: it exists completely or not at all.
 * Does nothing for someone who already has one, so an impatient second tap is harmless.
 */
export async function createRestaurant(
  db: Database,
  owner: { id: string; fullName: string },
  draft: z.output<typeof restaurantDraft>,
): Promise<void> {
  const id = crypto.randomUUID();
  await withTenant(db, id, async (tx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended('signup:' || ${owner.id}::text, 0))`.execute(tx);
    const existing = await sql`select 1 from app.memberships_for_user(${owner.id}::uuid)`.execute(tx);
    if (existing.rows.length) return;

    const slug = `${draft.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 40)}-${newToken()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 6)}`.replace(/^-+/, '');
    await tx.insertInto('restaurants').values({ id, name: draft.name, slug }).execute();
    await sql`select app.seed_default_roles(${id}::uuid)`.execute(tx);
    const registration = await tx
      .insertInto('tax_registrations')
      .values({
        restaurant_id: id,
        scheme: 'unregistered', // the owner enters the GSTIN in settings
        legal_name: draft.name,
        state_code: draft.state_code,
        is_union_territory: UTGST_STATES.includes(draft.state_code),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const branch = await tx
      .insertInto('branches')
      .values({ restaurant_id: id, tax_registration_id: registration.id, name: draft.branch_name })
      .returning('id')
      .executeTakeFirstOrThrow();
    await tx
      .insertInto('kitchen_stations')
      .values({ restaurant_id: id, branch_id: branch.id, name: 'Kitchen', is_default: true })
      .execute();
    const staff = await tx
      .insertInto('staff_members')
      .values((eb) => ({
        restaurant_id: id,
        user_id: owner.id,
        display_name: owner.fullName,
        role_id: eb.selectFrom('roles').where('key', '=', 'owner').select('id').$asScalar().$notNull(),
      }))
      .returning('id')
      .executeTakeFirstOrThrow();
    await sql`select app.start_trial()`.execute(tx);
    await writeAudit(tx, {
      actor_type: 'staff',
      actor_id: staff.id,
      action: 'restaurant.created',
      entity_type: 'restaurant',
      entity_id: id,
      after: { name: draft.name },
    });
  });
}

/** The current plan as bought, whether or not it has ended. */
async function currentPlan(tx: Tx) {
  return tx
    .selectFrom('subscriptions as s')
    .innerJoin('plans as p', 'p.id', 's.plan_id')
    .orderBy(sql`s.status = 'cancelled'`)
    .orderBy('s.created_at', 'desc')
    .select([
      's.status',
      's.current_period_end',
      'p.name as plan_name',
      sql<Record<string, boolean | number>>`(
        select coalesce(jsonb_object_agg(e.key, e.value), '{}') || s.overrides
        from app.plan_entitlements e where e.plan_id = p.id)`.as('entitlements'),
    ])
    .executeTakeFirstOrThrow();
}

/** The current plan. While restricted, paid features are off and the device count stays. */
export async function loadSubscription(tx: Tx): Promise<Me['subscription']> {
  const row = await currentPlan(tx);
  const off = row.status === 'restricted' || row.status === 'cancelled';
  return {
    status: row.status,
    plan_name: row.plan_name,
    current_period_end: new Date(row.current_period_end).toISOString(),
    entitlements: Object.fromEntries(
      // Reports stay as the plan had them: a restaurant's records are never held back.
      Object.entries(row.entitlements).map(([key, value]) => [
        key,
        off && typeof value === 'boolean' && key !== 'all_reports' ? false : value,
      ]),
    ),
  };
}

export type PlanFeature = 'kitchen_display' | 'gateway_payments' | 'all_reports';
const FEATURE_NAMES: Record<PlanFeature, string> = {
  kitchen_display: 'The kitchen screen',
  gateway_payments: 'UPI through a payment gateway',
  all_reports: 'This report',
};

/** Paid features follow the plan; while the plan has ended they are off (loadSubscription). */
export async function requireFeature(tx: Tx, feature: PlanFeature) {
  const { status, entitlements } = await loadSubscription(tx);
  if (entitlements[feature]) return;
  const ended = status === 'restricted' || status === 'cancelled';
  throw new AppError(
    403,
    ended ? 'PLAN_ENDED' : 'PLAN_FEATURE',
    ended
      ? `${FEATURE_NAMES[feature]} stopped when your plan ended. Renew it to use it again.`
      : `${FEATURE_NAMES[feature]} is part of the Professional plan.`,
    { feature },
  );
}

/** An ended plan stops editing, never the service of the day. */
export async function requireActivePlan(tx: Tx) {
  const { status } = await loadSubscription(tx);
  if (status === 'restricted' || status === 'cancelled') {
    throw new AppError(403, 'PLAN_ENDED', 'Your plan has ended. Renew it to change the menu.');
  }
}

const BRANCH_COLUMNS = [
  'id',
  'name',
  'address',
  'phone',
  'fssai_number',
  sql<string>`to_char(business_day_start, 'HH24:MI')`.as('business_day_start'),
  'upi_vpa',
  'tax_registration_id',
] as const;

export function tenancyRoutes(app: FastifyInstance, deps: Deps) {
  staffRoute(app, deps, {
    method: 'GET',
    url: '/auth/me',
    access: 'any_staff',
    handler: async ({ tx, auth }): Promise<Me> => {
      const restaurant = await tx
        .selectFrom('restaurants')
        .select(['id', 'name', 'prices_include_tax'])
        .executeTakeFirstOrThrow();
      const branches = auth.branchIds.size
        ? await tx
            .selectFrom('branches')
            .where('id', 'in', [...auth.branchIds])
            .where('is_active', '=', true)
            .orderBy('created_at')
            .select(BRANCH_COLUMNS)
            .execute()
        : [];
      const device = auth.deviceId
        ? await tx
            .selectFrom('devices')
            .where('id', '=', auth.deviceId)
            .select(['id', 'name', 'kind'])
            .executeTakeFirstOrThrow()
        : null;
      const user = auth.deviceId
        ? null
        : await tx
            .selectFrom('users as u')
            .innerJoin('staff_members as s', 's.user_id', 'u.id')
            .where('s.id', '=', auth.staffId)
            .select('u.email')
            .executeTakeFirst();
      return {
        staff: {
          id: auth.staffId,
          display_name: auth.displayName,
          role_key: auth.roleKey,
          role_name: auth.roleName,
        },
        email: user?.email ?? null,
        restaurant,
        branches,
        permissions: [...auth.permissions],
        device,
        subscription: await loadSubscription(tx),
      };
    },
  });

  staffRoute(app, deps, {
    method: 'PATCH',
    url: '/restaurant',
    access: 'settings.manage',
    body: restaurantUpdateBody,
    handler: async ({ tx, auth, body, audit, emit }) => {
      if (!Object.keys(body).length) throw nothingToChange();
      const columns = ['id', 'name', 'prices_include_tax'] as const;
      const before = await tx.selectFrom('restaurants').select(columns).executeTakeFirstOrThrow();
      const after = await tx
        .updateTable('restaurants')
        .set(body)
        .where('id', '=', auth.restaurantId)
        .returning(columns)
        .executeTakeFirstOrThrow();
      await audit({ action: 'restaurant.changed', entity_type: 'restaurant', entity_id: after.id, before, after });
      for (const branchId of auth.branchIds) emit(branchId, 'settings.changed', null);
      return { restaurant: after };
    },
  });

  staffRoute(app, deps, {
    method: 'PATCH',
    url: '/branches/:id',
    access: 'settings.manage',
    params: idParams,
    body: branchUpdateBody,
    handler: async ({ tx, auth, params, body, audit, emit }) => {
      requireBranch(auth, params.id);
      if (!Object.keys(body).length) throw nothingToChange();
      const before = await tx
        .selectFrom('branches')
        .where('id', '=', params.id)
        .select(BRANCH_COLUMNS)
        .executeTakeFirstOrThrow();
      const after = await tx
        .updateTable('branches')
        .set(body)
        .where('id', '=', params.id)
        .returning(BRANCH_COLUMNS)
        .executeTakeFirstOrThrow();
      await audit({
        action: 'branch.changed',
        entity_type: 'branch',
        entity_id: params.id,
        branch_id: params.id,
        before,
        after,
      });
      emit(params.id, 'settings.changed', params.id);
      return { branch: after };
    },
  });

  const TAX_COLUMNS = ['id', 'scheme', 'gstin', 'legal_name', 'state_code'] as const;
  staffRoute(app, deps, {
    method: 'GET',
    url: '/tax-registrations',
    access: 'settings.manage',
    handler: async ({ tx }) => ({
      tax_registrations: await tx.selectFrom('tax_registrations').orderBy('created_at').select(TAX_COLUMNS).execute(),
    }),
  });

  staffRoute(app, deps, {
    method: 'PUT',
    url: '/tax-registrations/:id',
    access: 'settings.manage',
    params: idParams,
    body: taxRegistrationBody,
    handler: async ({ tx, params, body, audit }) => {
      const before = found(
        await tx.selectFrom('tax_registrations').where('id', '=', params.id).select(TAX_COLUMNS).executeTakeFirst(),
        'This registration',
      );
      const after = await tx
        .updateTable('tax_registrations')
        .set({ ...body, is_union_territory: UTGST_STATES.includes(body.state_code) })
        .where('id', '=', params.id)
        .returning(TAX_COLUMNS)
        .executeTakeFirstOrThrow();
      await audit({
        action: 'tax_registration.changed',
        entity_type: 'tax_registration',
        entity_id: params.id,
        before,
        after,
      });
      return { tax_registration: after };
    },
  });
}

const nothingToChange = () => new AppError(400, 'INVALID_INPUT', 'There is nothing to change.');
