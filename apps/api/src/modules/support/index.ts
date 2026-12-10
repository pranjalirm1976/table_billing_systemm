// Support both ways, and what a restaurant sees of its own subscription. A ticket is a
// conversation; support looks inside a restaurant only while the owner allows it.
import {
  idParams,
  type MySubscription,
  type Reminder,
  type SubscriptionPayment,
  type SupportAccess,
  type SupportMessage,
  type SupportTicket,
  supportAccessBody,
  supportMessageBody,
  supportTicketBody,
  ticketStatusBody,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError, found } from '../../http/errors.ts';
import { staffRoute } from '../../http/routes.ts';
import { loadSubscription } from '../tenancy/index.ts';

const iso = (d: Date) => d.toISOString();

/** Tickets with their counts. Who opened one is the first message's author. */
export function ticketRows(tx: Tx) {
  return tx
    .selectFrom('support_tickets as t')
    .innerJoin('restaurants as r', 'r.id', 't.restaurant_id')
    .select([
      't.id',
      't.restaurant_id',
      'r.name as restaurant_name',
      't.subject',
      't.status',
      't.priority',
      't.created_at',
      't.updated_at',
      sql<number>`(select count(*) from app.support_messages m where m.ticket_id = t.id)::int`.as('messages_count'),
      sql<boolean>`coalesce((select m.from_platform from app.support_messages m where m.ticket_id = t.id
        order by m.created_at desc limit 1), false)`.as('last_from_platform'),
      sql<string | null>`(select m.author_name from app.support_messages m where m.ticket_id = t.id
        order by m.created_at limit 1)`.as('opened_by'),
    ])
    .orderBy('t.updated_at', 'desc');
}
type TicketRow = Awaited<ReturnType<ReturnType<typeof ticketRows>['execute']>>[number];
export const toTicket = (row: TicketRow): SupportTicket => ({
  ...row,
  status: row.status as SupportTicket['status'],
  priority: row.priority as SupportTicket['priority'],
  created_at: iso(row.created_at),
  updated_at: iso(row.updated_at),
});

export async function ticketMessages(tx: Tx, ticketId: string): Promise<SupportMessage[]> {
  const rows = await tx
    .selectFrom('support_messages')
    .where('ticket_id', '=', ticketId)
    .orderBy('created_at')
    .select(['id', 'from_platform', 'author_name', 'body', 'created_at'])
    .execute();
  return rows.map((m) => ({ ...m, created_at: iso(m.created_at) }));
}

/** Adds a message and moves the ticket on: it then waits on the other side. */
export async function addMessage(
  tx: Tx,
  ticket: { id: string; restaurant_id: string },
  from: { platform: boolean; name: string },
  body: string,
) {
  await tx
    .insertInto('support_messages')
    .values({
      restaurant_id: ticket.restaurant_id,
      ticket_id: ticket.id,
      from_platform: from.platform,
      author_name: from.name,
      body,
    })
    .execute();
  await tx
    .updateTable('support_tickets')
    .set({ status: from.platform ? 'waiting' : 'open', updated_at: sql<Date>`now()` })
    .where('id', '=', ticket.id)
    .execute();
}

export const paymentRows = (tx: Tx) =>
  tx
    .selectFrom('subscription_payments')
    .orderBy('created_at', 'desc')
    .limit(50)
    .select([
      'id',
      'amount_paise',
      'tax_paise',
      'status',
      'method',
      'provider_payment_id as reference',
      'period_start',
      'period_end',
      'created_at',
    ]);
export const toPayment = (
  p: Awaited<ReturnType<ReturnType<typeof paymentRows>['execute']>>[number],
): SubscriptionPayment => ({
  ...p,
  amount_paise: Number(p.amount_paise),
  tax_paise: Number(p.tax_paise),
  period_start: iso(p.period_start),
  period_end: iso(p.period_end),
  created_at: iso(p.created_at),
});

export const reminderRows = (tx: Tx) =>
  tx
    .selectFrom('reminders as m')
    .innerJoin('restaurants as r', 'r.id', 'm.restaurant_id')
    .orderBy('m.created_at', 'desc')
    .select([
      'm.id',
      'm.restaurant_id',
      'r.name as restaurant_name',
      'm.kind',
      'm.to_email',
      'm.subject',
      'm.created_at',
      'm.sent_at',
      'm.error',
    ]);
export const toReminder = (m: Awaited<ReturnType<ReturnType<typeof reminderRows>['execute']>>[number]): Reminder => ({
  ...m,
  kind: m.kind as Reminder['kind'],
  created_at: iso(m.created_at),
  sent_at: m.sent_at ? iso(m.sent_at) : null,
});

export const accessRows = (tx: Tx) =>
  tx
    .selectFrom('support_access_grants')
    .orderBy('created_at', 'desc')
    .limit(20)
    .select([
      'id',
      'restaurant_id',
      'reason',
      'granted_by_staff_id',
      'created_at',
      'expires_at',
      'revoked_at',
      sql<boolean>`revoked_at is null and expires_at > now()`.as('active'),
    ]);
export const toAccess = (
  g: Awaited<ReturnType<ReturnType<typeof accessRows>['execute']>>[number],
  grantedBy: string,
): SupportAccess & { active: boolean } => ({
  id: g.id,
  reason: g.reason,
  granted_by: grantedBy,
  created_at: iso(g.created_at),
  expires_at: iso(g.expires_at),
  revoked_at: g.revoked_at ? iso(g.revoked_at) : null,
  active: g.active,
});

async function myTicket(tx: Tx, id: string) {
  return found(await ticketRows(tx).where('t.id', '=', id).executeTakeFirst(), 'This ticket');
}

export function supportRoutes(app: FastifyInstance, deps: Deps) {
  staffRoute(app, deps, {
    method: 'GET',
    url: '/subscription',
    access: 'subscription.manage',
    handler: async ({ tx }): Promise<MySubscription> => {
      const current = await loadSubscription(tx);
      const row = found(
        await tx
          .selectFrom('subscriptions as s')
          .innerJoin('plans as p', 'p.id', 's.plan_id')
          .where('s.status', '<>', 'cancelled')
          .select(['p.key', 's.interval', 's.current_period_start'])
          .executeTakeFirst(),
        'Your subscription',
      );
      return {
        ...current,
        plan_key: row.key,
        interval: row.interval,
        current_period_start: iso(row.current_period_start),
        payments: (await paymentRows(tx).execute()).map(toPayment),
        reminders: (await reminderRows(tx).limit(20).execute()).map(toReminder),
      };
    },
  });

  staffRoute(app, deps, {
    method: 'GET',
    url: '/support/tickets',
    access: 'reports.view',
    handler: async ({ tx }) => ({ tickets: (await ticketRows(tx).limit(100).execute()).map(toTicket) }),
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/support/tickets',
    access: 'reports.view',
    body: supportTicketBody,
    handler: async ({ tx, auth, body, audit }) => {
      const { id } = await tx
        .insertInto('support_tickets')
        .values({
          restaurant_id: auth.restaurantId,
          opened_by_staff_id: auth.staffId,
          subject: body.subject,
          priority: body.priority,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const ticket = { id, restaurant_id: auth.restaurantId };
      await addMessage(tx, ticket, { platform: false, name: auth.displayName }, body.body);
      await audit({ action: 'support.ticket_opened', entity_type: 'support_ticket', entity_id: id });
      return { ticket: toTicket(await myTicket(tx, id)) };
    },
  });

  staffRoute(app, deps, {
    method: 'GET',
    url: '/support/tickets/:id',
    access: 'reports.view',
    params: idParams,
    handler: async ({ tx, params }) => ({
      ticket: toTicket(await myTicket(tx, params.id)),
      messages: await ticketMessages(tx, params.id),
    }),
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/support/tickets/:id/messages',
    access: 'reports.view',
    params: idParams,
    body: supportMessageBody,
    handler: async ({ tx, auth, params, body }) => {
      const ticket = await myTicket(tx, params.id);
      await addMessage(tx, ticket, { platform: false, name: auth.displayName }, body.body);
      return { ticket: toTicket(await myTicket(tx, params.id)), messages: await ticketMessages(tx, params.id) };
    },
  });

  staffRoute(app, deps, {
    method: 'PUT',
    url: '/support/tickets/:id/status',
    access: 'reports.view',
    params: idParams,
    body: ticketStatusBody,
    handler: async ({ tx, params, body }) => {
      await myTicket(tx, params.id);
      await tx
        .updateTable('support_tickets')
        .set({ status: body.status, updated_at: sql<Date>`now()` })
        .where('id', '=', params.id)
        .execute();
      return { ticket: toTicket(await myTicket(tx, params.id)) };
    },
  });

  staffRoute(app, deps, {
    method: 'GET',
    url: '/support/access',
    access: 'settings.manage',
    handler: async ({ tx }) => {
      const grants = await accessRows(tx).execute();
      const names = new Map(
        (await tx.selectFrom('staff_members').select(['id', 'display_name']).execute()).map((m) => [
          m.id,
          m.display_name,
        ]),
      );
      return { access: grants.map((g) => toAccess(g, names.get(g.granted_by_staff_id) ?? '')) };
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/support/access',
    access: 'settings.manage',
    body: supportAccessBody,
    handler: async ({ tx, auth, body, audit }) => {
      const open = await tx
        .selectFrom('support_access_grants')
        .where('revoked_at', 'is', null)
        .where('expires_at', '>', sql<Date>`now()`)
        .select('id')
        .executeTakeFirst();
      if (open) throw new AppError(409, 'ACCESS_ALREADY_GIVEN', 'Support can already look. End that first.');
      const { id } = await tx
        .insertInto('support_access_grants')
        .values({
          restaurant_id: auth.restaurantId,
          granted_by_staff_id: auth.staffId,
          reason: body.reason,
          expires_at: sql<Date>`now() + make_interval(hours => ${body.hours}::int)`,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await audit({
        action: 'support.access_given',
        entity_type: 'support_access',
        entity_id: id,
        after: { hours: body.hours },
        reason: body.reason,
      });
      return {};
    },
  });

  staffRoute(app, deps, {
    method: 'DELETE',
    url: '/support/access/:id',
    access: 'settings.manage',
    params: idParams,
    handler: async ({ tx, params, audit }) => {
      const ended = await tx
        .updateTable('support_access_grants')
        .set({ revoked_at: sql<Date>`now()` })
        .where('id', '=', params.id)
        .where('revoked_at', 'is', null)
        .returning('id')
        .executeTakeFirst();
      found(ended, 'This access');
      await audit({ action: 'support.access_ended', entity_type: 'support_access', entity_id: params.id });
      return {};
    },
  });
}
