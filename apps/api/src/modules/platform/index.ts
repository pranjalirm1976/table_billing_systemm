// Super Admin. Runs as the database role app_platform, which has no rights on a
// restaurant's orders, bills or customers.
import {
  idParams,
  loginBody,
  type Plan,
  type PlatformRestaurant,
  platformRestaurantsQuery,
  platformStatusBody,
  platformSubscriptionBody,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { clearCookie, setCookie } from '../../http/cookies.ts';
import { AppError, found } from '../../http/errors.ts';
import { byEmail, platformRoute, publicRoute } from '../../http/routes.ts';
import { newToken, sha256 } from '../../http/secrets.ts';
import { writeAudit } from '../audit/index.ts';

const SESSION_HOURS = 8;

export function platformRoutes(app: FastifyInstance, deps: Deps) {
  publicRoute(app, {
    method: 'POST',
    url: '/platform/login',
    access: 'public',
    limit: { max: 10, minutes: 15, by: byEmail },
    body: loginBody,
    handler: async ({ body, reply }) => {
      const person = await deps.auth.signIn(body.email, body.password, body.totp);
      const db = deps.platformDb.withSchema('app');
      const admin = await db
        .selectFrom('platform_admins')
        .where('user_id', '=', person.id)
        .select('user_id')
        .executeTakeFirst();
      // Restaurant staff learn nothing here: the answer is the one for a wrong password.
      if (!admin) throw new AppError(401, 'WRONG_LOGIN', 'The email address or password is wrong.');
      if (!person.usedSecondFactor) {
        throw new AppError(403, 'TOTP_SETUP_REQUIRED', 'Set up two-step login first. It is required here.');
      }
      const token = newToken();
      await db
        .insertInto('platform_sessions')
        .values({
          user_id: person.id,
          token_hash: sha256(token),
          expires_at: sql<Date>`now() + make_interval(hours => ${SESSION_HOURS}::int)`,
        })
        .execute();
      setCookie(reply, deps.config, 'platform', token, SESSION_HOURS * 3_600);
      return {};
    },
  });

  platformRoute(app, deps, {
    method: 'POST',
    url: '/platform/logout',
    access: 'platform',
    handler: async ({ tx, auth, reply }) => {
      await tx
        .updateTable('platform_sessions')
        .set({ revoked_at: sql<Date>`now()` })
        .where('id', '=', auth.session_id)
        .execute();
      clearCookie(reply, deps.config, 'platform');
    },
  });

  platformRoute(app, deps, {
    method: 'GET',
    url: '/platform/me',
    access: 'platform',
    handler: async ({ auth }) => ({ full_name: auth.full_name, email: auth.email, level: auth.level }),
  });

  platformRoute(app, deps, {
    method: 'GET',
    url: '/platform/plans',
    access: 'platform',
    handler: async ({ tx }): Promise<{ plans: Plan[] }> => {
      const plans = await latestPlans(tx).execute();
      return {
        plans: plans
          .map((p) => ({ ...p, monthly_paise: Number(p.monthly_paise), annual_paise: Number(p.annual_paise) }))
          .sort((a, b) => a.monthly_paise - b.monthly_paise),
      };
    },
  });

  platformRoute(app, deps, {
    method: 'GET',
    url: '/platform/restaurants',
    access: 'platform',
    query: platformRestaurantsQuery,
    handler: async ({ tx, query }): Promise<{ restaurants: PlatformRestaurant[] }> => {
      let rows = restaurants(tx).orderBy('r.created_at', 'desc').limit(200);
      if (query.search) {
        const pattern = `%${query.search.replace(/[\\%_]/g, '\\$&')}%`;
        rows = rows.where('r.name', 'ilike', pattern);
      }
      return { restaurants: (await rows.execute()).map(toRestaurant) };
    },
  });

  platformRoute(app, deps, {
    method: 'PUT',
    url: '/platform/restaurants/:id/status',
    access: 'platform_owner',
    params: idParams,
    body: platformStatusBody,
    handler: async ({ tx, auth, params, body, request }) => {
      const before = await loadRestaurant(tx, params.id);
      await tx.updateTable('restaurants').set({ status: body.status }).where('id', '=', params.id).execute();
      await writeAudit(tx, {
        actor_type: 'platform',
        actor_id: auth.user_id,
        restaurant_id: params.id,
        action: body.status === 'suspended' ? 'restaurant.suspended' : 'restaurant.reactivated',
        entity_type: 'restaurant',
        entity_id: params.id,
        before: { status: before.status },
        after: { status: body.status },
        reason: body.reason,
        ip: request.ip,
      });
      return { restaurant: await loadRestaurant(tx, params.id) };
    },
  });

  platformRoute(app, deps, {
    method: 'PUT',
    url: '/platform/restaurants/:id/subscription',
    access: 'platform_owner',
    params: idParams,
    body: platformSubscriptionBody,
    handler: async ({ tx, auth, params, body, request }) => {
      const before = await loadRestaurant(tx, params.id);
      const plan = found(
        (await latestPlans(tx).execute()).find((p) => p.key === body.plan_key),
        'This plan',
      );
      const end = new Date(body.current_period_end);
      if (body.status !== 'restricted' && end <= new Date()) {
        throw new AppError(400, 'INVALID_INPUT', 'The end date must be in the future.');
      }
      const changed = await tx
        .updateTable('subscriptions')
        .set({
          // Someone who stays on their plan also keeps the price they signed up for.
          ...(before.plan_key === plan.key ? {} : { plan_id: plan.id }),
          status: body.status,
          interval: body.interval,
          current_period_end: end,
          current_period_start: sql<Date>`least(current_period_start, ${end}::timestamptz - interval '1 second')`,
          grace_until: null,
        })
        .where('restaurant_id', '=', params.id)
        .where('status', '<>', 'cancelled')
        .returning('id')
        .executeTakeFirst();
      found(changed, 'This subscription');
      const after = await loadRestaurant(tx, params.id);
      const summary = (r: PlatformRestaurant) => ({
        plan: r.plan_key,
        status: r.subscription_status,
        interval: r.interval,
        ends: r.current_period_end,
      });
      await writeAudit(tx, {
        actor_type: 'platform',
        actor_id: auth.user_id,
        restaurant_id: params.id,
        action: 'subscription.changed',
        entity_type: 'subscription',
        entity_id: changed?.id,
        before: summary(before),
        after: summary(after),
        reason: body.reason,
        ip: request.ip,
      });
      return { restaurant: after };
    },
  });
}

const latestPlans = (tx: Tx) =>
  tx
    .selectFrom('plans')
    .distinctOn('key')
    .orderBy('key')
    .orderBy('version', 'desc')
    .select(['id', 'key', 'name', 'monthly_paise', 'annual_paise']);

const restaurants = (tx: Tx) =>
  tx
    .selectFrom('restaurants as r')
    .leftJoin('subscriptions as s', (join) =>
      join.onRef('s.restaurant_id', '=', 'r.id').on('s.status', '<>', 'cancelled'),
    )
    .leftJoin('plans as p', 'p.id', 's.plan_id')
    .select([
      'r.id',
      'r.name',
      'r.status',
      'r.created_at',
      'p.key as plan_key',
      'p.name as plan_name',
      's.status as subscription_status',
      's.interval',
      's.current_period_end',
    ]);

type Row = Awaited<ReturnType<ReturnType<typeof restaurants>['execute']>>[number];
const toRestaurant = (row: Row): PlatformRestaurant => ({
  ...row,
  created_at: row.created_at.toISOString(),
  current_period_end: row.current_period_end?.toISOString() ?? null,
});

async function loadRestaurant(tx: Tx, id: string): Promise<PlatformRestaurant> {
  return toRestaurant(found(await restaurants(tx).where('r.id', '=', id).executeTakeFirst(), 'This restaurant'));
}
