// Running the platform day to day: what needs a call today, each restaurant's profile,
// renewals paid outside the app, plan versions, support and analytics. Super Admin sees
// counts and dates of a restaurant's work, never its orders, bills or guests.
import {
  idParams,
  type Onboarding,
  type PlatformAnalytics,
  type PlatformAuditEntry,
  type PlatformPlan,
  type PlatformProfile,
  type PlatformToday,
  planKeyParams,
  planVersionBody,
  platformAuditQuery,
  platformPaymentBody,
  platformTicketsQuery,
  supportMessageBody,
  ticketStatusBody,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError, found } from '../../http/errors.ts';
import { platformRoute } from '../../http/routes.ts';
import { writeAudit } from '../audit/index.ts';
import {
  accessRows,
  addMessage,
  paymentRows,
  reminderRows,
  ticketMessages,
  ticketRows,
  toAccess,
  toPayment,
  toReminder,
  toTicket,
} from '../support/index.ts';
import { latestPlans, loadRestaurant, restaurants, toRestaurant } from './restaurants.ts';

const iso = (d: Date | null) => d?.toISOString() ?? null;

async function onboarding(tx: Tx, id?: string) {
  let rows = tx.selectFrom(sql<Onboarding & { restaurant_id: string }>`app.onboarding()`.as('o')).selectAll();
  if (id) rows = rows.where('o.restaurant_id', '=', id);
  return (await rows.execute()).map((o) => ({
    ...o,
    first_order_at: iso(o.first_order_at as unknown as Date | null),
    first_bill_at: iso(o.first_bill_at as unknown as Date | null),
    last_order_at: iso(o.last_order_at as unknown as Date | null),
  }));
}

/** The first step a new restaurant has not done yet. */
function nextStep(o: Onboarding) {
  if (o.dishes === 0) return 'Add the menu';
  if (o.tables === 0) return 'Add tables';
  if (o.devices === 0) return 'Connect a device';
  if (!o.first_order_at) return 'Take the first order';
  return 'Print the first bill';
}

async function ticketFor(tx: Tx, id: string) {
  return found(await ticketRows(tx).where('t.id', '=', id).executeTakeFirst(), 'This ticket');
}

export function operationRoutes(app: FastifyInstance, deps: Deps) {
  platformRoute(app, deps, {
    method: 'GET',
    url: '/platform/today',
    access: 'platform',
    handler: async ({ tx }): Promise<PlatformToday> => {
      const list = async (build: (q: ReturnType<typeof restaurants>) => ReturnType<typeof restaurants>) =>
        (await build(restaurants(tx)).limit(100).execute()).map(toRestaurant);
      const active = (q: ReturnType<typeof restaurants>) => q.where('r.status', '=', 'active');
      const signedUp = await list((q) =>
        active(q)
          .where('r.created_at', '<', sql<Date>`now() - interval '7 days'`)
          .where('r.created_at', '>', sql<Date>`now() - interval '60 days'`)
          .orderBy('r.created_at'),
      );
      const progress = new Map((await onboarding(tx)).map((o) => [o.restaurant_id, o]));
      return {
        ending: await list((q) =>
          active(q)
            .where('s.status', 'in', ['trialing', 'active'])
            .where('s.current_period_end', '<=', sql<Date>`now() + interval '7 days'`)
            .orderBy('s.current_period_end'),
        ),
        past_due: await list((q) => active(q).where('s.status', '=', 'past_due').orderBy('s.current_period_end')),
        restricted: await list((q) =>
          active(q).where('s.status', '=', 'restricted').orderBy('s.current_period_end', 'desc').limit(20),
        ),
        new_restaurants: await list((q) =>
          q.where('r.created_at', '>', sql<Date>`now() - interval '7 days'`).orderBy('r.created_at', 'desc'),
        ),
        tickets: (await ticketRows(tx).where('t.status', '=', 'open').limit(50).execute()).map(toTicket),
        unsent_reminders: (
          await reminderRows(tx).where('m.sent_at', 'is', null).orderBy('m.created_at').limit(50).execute()
        ).map(toReminder),
        stuck: signedUp.flatMap((r) => {
          const o = progress.get(r.id);
          return o && !o.first_bill_at ? [{ ...r, step: nextStep(o) }] : [];
        }),
      };
    },
  });

  platformRoute(app, deps, {
    method: 'GET',
    url: '/platform/restaurants/:id',
    access: 'platform',
    params: idParams,
    handler: async ({ tx, params }): Promise<PlatformProfile> => {
      const restaurant = await loadRestaurant(tx, params.id);
      const [progress] = await onboarding(tx, params.id);
      const usage = await tx
        .selectFrom('platform_usage_daily')
        .where('restaurant_id', '=', params.id)
        .where('usage_date', '>', sql<string>`current_date - 30`)
        .orderBy('usage_date')
        .select([
          sql<string>`usage_date::text`.as('date'),
          'orders_count as orders',
          'qr_orders_count as qr_orders',
          'bills_count as bills',
          'active_devices as devices',
        ])
        .execute();
      return {
        restaurant,
        onboarding: found(progress, 'This restaurant'),
        usage,
        payments: (await paymentRows(tx).where('restaurant_id', '=', params.id).execute()).map(toPayment),
        tickets: (await ticketRows(tx).where('t.restaurant_id', '=', params.id).limit(50).execute()).map(toTicket),
        // Super Admin cannot read staff names; the restaurant's own screen shows who gave it.
        access: (await accessRows(tx).where('restaurant_id', '=', params.id).execute()).map((g) =>
          toAccess(g, 'The restaurant'),
        ),
        reminders: (await reminderRows(tx).where('m.restaurant_id', '=', params.id).limit(30).execute()).map(
          toReminder,
        ),
      };
    },
  });

  platformRoute(app, deps, {
    method: 'POST',
    url: '/platform/restaurants/:id/payments',
    access: 'platform_owner',
    params: idParams,
    body: platformPaymentBody,
    handler: async ({ tx, auth, params, body, request }) => {
      const before = await loadRestaurant(tx, params.id);
      const plan = found(
        (await latestPlans(tx).execute()).find((p) => p.key === body.plan_key),
        'This plan',
      );
      const subscription = found(
        await tx
          .selectFrom('subscriptions')
          .where('restaurant_id', '=', params.id)
          .where('status', '<>', 'cancelled')
          .select(['id', 'plan_id', 'current_period_end'])
          .forUpdate()
          .executeTakeFirst(),
        'This subscription',
      );
      if (body.reference) {
        const twice = await tx
          .selectFrom('subscription_payments')
          .where('provider_payment_id', '=', body.reference)
          .select('id')
          .executeTakeFirst();
        if (twice) throw new AppError(409, 'PAYMENT_RECORDED', 'A payment with this reference is already recorded.');
      }
      // A renewal paid early runs on from the old end; a late one starts today.
      const start = new Date(Math.max(subscription.current_period_end.getTime(), Date.now()));
      const end = new Date(body.period_end);
      if (end <= start) {
        throw new AppError(400, 'INVALID_INPUT', 'The plan must run past its current end date.', {
          field: 'period_end',
        });
      }
      const { id } = await tx
        .insertInto('subscription_payments')
        .values({
          restaurant_id: params.id,
          subscription_id: subscription.id,
          amount_paise: body.amount_paise,
          tax_paise: body.tax_paise,
          status: 'succeeded',
          method: body.method,
          provider_payment_id: body.reference,
          period_start: start,
          period_end: end,
          recorded_by: auth.user_id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx
        .updateTable('subscriptions')
        .set({
          // Someone who stays on their plan also keeps the price they signed up for.
          ...(before.plan_key === plan.key ? {} : { plan_id: plan.id }),
          status: 'active',
          interval: body.interval,
          current_period_start: start,
          current_period_end: end,
          grace_until: null,
        })
        .where('id', '=', subscription.id)
        .execute();
      const after = await loadRestaurant(tx, params.id);
      await writeAudit(tx, {
        actor_type: 'platform',
        actor_id: auth.user_id,
        restaurant_id: params.id,
        action: 'subscription.paid',
        entity_type: 'subscription_payment',
        entity_id: id,
        before: { plan: before.plan_key, status: before.subscription_status, ends: before.current_period_end },
        after: {
          plan: after.plan_key,
          status: after.subscription_status,
          ends: after.current_period_end,
          amount_paise: body.amount_paise,
          method: body.method,
        },
        reason: body.reference ? `Payment ${body.reference}` : `Paid by ${body.method.replace('_', ' ')}`,
        ip: request.ip,
      });
      return { restaurant: after };
    },
  });

  platformRoute(app, deps, {
    method: 'GET',
    url: '/platform/plan-versions',
    access: 'platform',
    handler: async ({ tx }): Promise<{ plans: PlatformPlan[] }> => {
      const rows = await tx
        .selectFrom('plans as p')
        .orderBy('p.key')
        .orderBy('p.version', 'desc')
        .select([
          'p.id',
          'p.key',
          'p.version',
          'p.name',
          'p.monthly_paise',
          'p.annual_paise',
          'p.created_at',
          sql<Record<string, boolean | number>>`(select coalesce(jsonb_object_agg(e.key, e.value), '{}')
            from app.plan_entitlements e where e.plan_id = p.id)`.as('entitlements'),
          sql<number>`(select count(*) from app.subscriptions s
            where s.plan_id = p.id and s.status <> 'cancelled')::int`.as('restaurants'),
        ])
        .execute();
      return {
        plans: rows.map((p) => ({
          ...p,
          monthly_paise: Number(p.monthly_paise),
          annual_paise: Number(p.annual_paise),
          created_at: p.created_at.toISOString(),
        })),
      };
    },
  });

  platformRoute(app, deps, {
    method: 'POST',
    url: '/platform/plans/:key/versions',
    access: 'platform_owner',
    params: planKeyParams,
    body: planVersionBody,
    handler: async ({ tx, auth, params, body, request }) => {
      const latest = found(
        (await latestPlans(tx).execute()).find((p) => p.key === params.key),
        'This plan',
      );
      const previous = await tx
        .selectFrom('plans')
        .where('id', '=', latest.id)
        .select(['version'])
        .executeTakeFirstOrThrow();
      const { id } = await tx
        .insertInto('plans')
        .values({
          key: params.key,
          version: previous.version + 1,
          name: body.name,
          monthly_paise: body.monthly_paise,
          annual_paise: body.annual_paise,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      // Entitlements carry over unless this version changes them.
      const old = await tx.selectFrom('plan_entitlements').where('plan_id', '=', latest.id).selectAll().execute();
      const entitlements = { ...Object.fromEntries(old.map((e) => [e.key, e.value])), ...body.entitlements };
      const values = Object.entries(entitlements).map(([key, value]) => ({
        plan_id: id,
        key,
        value: JSON.stringify(value),
      }));
      if (values.length) await tx.insertInto('plan_entitlements').values(values).execute();
      // Plans are not a restaurant's: the entry belongs to the platform alone, so it has none.
      request.log.info({ plan: params.key, version: previous.version + 1, admin: auth.user_id }, 'plan version');
      return { version: previous.version + 1 };
    },
  });

  platformRoute(app, deps, {
    method: 'GET',
    url: '/platform/tickets',
    access: 'platform',
    query: platformTicketsQuery,
    handler: async ({ tx, query }) => {
      let rows = ticketRows(tx).limit(200);
      if (query.status) rows = rows.where('t.status', '=', query.status);
      return { tickets: (await rows.execute()).map(toTicket) };
    },
  });

  platformRoute(app, deps, {
    method: 'GET',
    url: '/platform/tickets/:id',
    access: 'platform',
    params: idParams,
    handler: async ({ tx, params }) => ({
      ticket: toTicket(await ticketFor(tx, params.id)),
      messages: await ticketMessages(tx, params.id),
    }),
  });

  platformRoute(app, deps, {
    method: 'POST',
    url: '/platform/tickets/:id/messages',
    access: 'platform',
    params: idParams,
    body: supportMessageBody,
    handler: async ({ tx, auth, params, body }) => {
      const ticket = await ticketFor(tx, params.id);
      // Restaurants see the first name only.
      const name = `${auth.full_name.split(' ')[0] || 'Support'}, support`;
      await addMessage(tx, ticket, { platform: true, name }, body.body);
      return { ticket: toTicket(await ticketFor(tx, params.id)), messages: await ticketMessages(tx, params.id) };
    },
  });

  platformRoute(app, deps, {
    method: 'PUT',
    url: '/platform/tickets/:id/status',
    access: 'platform',
    params: idParams,
    body: ticketStatusBody,
    handler: async ({ tx, params, body }) => {
      await ticketFor(tx, params.id);
      await tx
        .updateTable('support_tickets')
        .set({ status: body.status, updated_at: sql<Date>`now()` })
        .where('id', '=', params.id)
        .execute();
      return { ticket: toTicket(await ticketFor(tx, params.id)) };
    },
  });

  platformRoute(app, deps, {
    method: 'GET',
    url: '/platform/restaurants/:id/support-view',
    access: 'platform',
    params: idParams,
    handler: async ({ tx, auth, params }) => {
      await loadRestaurant(tx, params.id);
      try {
        const { rows } = await sql<{
          created_at: Date;
          actor: string;
          action: string;
          entity_type: string;
          reason: string | null;
        }>`select * from app.support_view(${params.id}, ${auth.user_id})`.execute(tx);
        return { entries: rows.map((r) => ({ ...r, created_at: r.created_at.toISOString() })) };
      } catch (error) {
        if ((error as Error).message.includes('NO_SUPPORT_ACCESS')) {
          throw new AppError(403, 'NO_SUPPORT_ACCESS', 'The owner has not let support look. Ask them in the ticket.');
        }
        throw error;
      }
    },
  });

  platformRoute(app, deps, {
    method: 'GET',
    url: '/platform/analytics',
    access: 'platform',
    handler: async ({ tx }): Promise<PlatformAnalytics> => {
      const monthly = sql<number>`case when s.interval = 'year' then p.annual_paise / 12.0 else p.monthly_paise end`;
      const byPlan = await tx
        .selectFrom('subscriptions as s')
        .innerJoin('plans as p', 'p.id', 's.plan_id')
        .innerJoin('restaurants as r', (j) => j.onRef('r.id', '=', 's.restaurant_id').on('r.status', '=', 'active'))
        .where('s.status', '<>', 'cancelled')
        .groupBy(['p.key'])
        .select([
          'p.key as plan_key',
          sql<string>`max(p.name)`.as('plan_name'),
          sql<number>`count(*)::int`.as('count'),
          sql<string>`coalesce(round(sum(${monthly}) filter (where s.status = 'active')), 0)::bigint::text`.as(
            'mrr_paise',
          ),
        ])
        .orderBy('p.key')
        .execute();
      const byStatus = await tx
        .selectFrom('subscriptions as s')
        .where('s.status', '<>', 'cancelled')
        .groupBy('s.status')
        .select(['s.status', sql<number>`count(*)::int`.as('count')])
        .execute();
      const signups = await tx
        .selectFrom('restaurants')
        .where('created_at', '>', sql<Date>`date_trunc('month', now()) - interval '11 months'`)
        .groupBy(sql`1`)
        .orderBy(sql`1`)
        .select([
          sql<string>`to_char(created_at at time zone 'Asia/Kolkata', 'YYYY-MM')`.as('month'),
          sql<number>`count(*)::int`.as('count'),
        ])
        .execute();
      // A trial converts when its restaurant has paid at least once since it began.
      const conversion = await sql<{ month: string; ended: number; paid: number }>`
        select to_char(r.created_at at time zone 'Asia/Kolkata', 'YYYY-MM') as month,
               count(*)::int as ended,
               count(*) filter (where exists (select 1 from app.subscription_payments sp
                 where sp.restaurant_id = r.id and sp.status = 'succeeded'))::int as paid
        from app.restaurants r
        where r.created_at > date_trunc('month', now()) - interval '11 months'
          and r.created_at < now() - interval '14 days'
        group by 1 order by 1`.execute(tx);
      const usage = await tx
        .selectFrom('platform_usage_daily')
        .where('usage_date', '>', sql<string>`current_date - 30`)
        .groupBy('usage_date')
        .orderBy('usage_date')
        .select([
          sql<string>`usage_date::text`.as('date'),
          sql<number>`count(*) filter (where orders_count > 0)::int`.as('restaurants'),
          sql<number>`sum(orders_count)::int`.as('orders'),
          sql<number>`sum(qr_orders_count)::int`.as('qr_orders'),
          sql<number>`sum(bills_count)::int`.as('bills'),
        ])
        .execute();
      const collected = await tx
        .selectFrom('subscription_payments')
        .where('status', '=', 'succeeded')
        .where('created_at', '>', sql<Date>`date_trunc('month', now()) - interval '11 months'`)
        .groupBy(sql`1`)
        .orderBy(sql`1`)
        .select([
          sql<string>`to_char(created_at at time zone 'Asia/Kolkata', 'YYYY-MM')`.as('month'),
          sql<string>`sum(amount_paise)::text`.as('amount_paise'),
        ])
        .execute();
      const plans = byPlan.map((p) => ({ ...p, mrr_paise: Number(p.mrr_paise) }));
      return {
        mrr_paise: plans.reduce((sum, p) => sum + p.mrr_paise, 0),
        by_status: byStatus,
        by_plan: plans,
        signups,
        conversion: conversion.rows,
        usage,
        collected: collected.map((c) => ({ ...c, amount_paise: Number(c.amount_paise) })),
      };
    },
  });

  platformRoute(app, deps, {
    method: 'GET',
    url: '/platform/audit',
    access: 'platform',
    query: platformAuditQuery,
    handler: async ({ tx, query }): Promise<{ entries: PlatformAuditEntry[] }> => {
      let rows = tx
        .selectFrom('audit_logs as a')
        .leftJoin('users as u', 'u.id', 'a.actor_id')
        .leftJoin('restaurants as r', 'r.id', 'a.restaurant_id')
        .where('a.actor_type', '=', 'platform')
        .orderBy('a.id', 'desc')
        .limit(100)
        .select([
          sql<string>`a.id::text`.as('id'),
          'a.created_at',
          'u.full_name as admin',
          'a.restaurant_id',
          'r.name as restaurant_name',
          'a.action',
          'a.before',
          'a.after',
          'a.reason',
        ]);
      if (query.restaurant_id) rows = rows.where('a.restaurant_id', '=', query.restaurant_id);
      if (query.before) rows = rows.where('a.id', '<', query.before);
      return {
        entries: (await rows.execute()).map((e) => ({ ...e, created_at: e.created_at.toISOString() })),
      };
    },
  });
}
