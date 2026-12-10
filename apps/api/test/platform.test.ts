// Running the platform (docs/architecture/07, Phase 7): plan limits, renewal reminders,
// support both ways, and Super Admin's renewals, plans, analytics and audit.
import type {
  MySubscription,
  PlatformAnalytics,
  PlatformPlan,
  PlatformProfile,
  PlatformToday,
  SupportTicket,
} from '@pos/contracts';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect } from '../src/db/index.ts';
import { type Mail, sendReminders } from '../src/jobs/reminders.ts';
import { testUrl } from './global-setup.ts';
import { CODE, newEmail, newRestaurant, ok, ownerSql, PASSWORD, signUp, startApp } from './helpers.ts';

let server: Awaited<ReturnType<typeof startApp>>;
const db = ownerSql();
const worker = connect(testUrl('app_worker'), 1);
beforeAll(async () => {
  server = await startApp();
});
afterAll(async () => {
  await worker.destroy();
  await db.end();
  await server.stop();
});

const DAY = 86_400_000;

/** Runs the job until the queue is empty: it sends 50 at a time, and other tests' restaurants are there too. */
async function drain(mailer: (mail: Mail) => Promise<void>, now?: Date) {
  for (let i = 0; i < 100; i++) {
    const { sent, failed } = await sendReminders(worker, mailer, now);
    if (sent + failed === 0) return;
  }
}
const ID = '00000000-0000-4000-8000-000000000000';

async function onPlan(restaurantId: string, key: string, status = 'active') {
  await db.query(
    `update app.subscriptions set status = $3::app.subscription_status, grace_until = null,
       plan_id = (select id from app.plans where key = $2 order by version desc limit 1),
       current_period_end = case when $3::text = 'restricted' then now() - interval '1 day' else now() + interval '30 days' end,
       current_period_start = now() - interval '60 days'
     where restaurant_id = $1`,
    [restaurantId, key, status],
  );
}

async function superAdmin(level: 'owner' | 'support' = 'owner') {
  const email = newEmail('admin');
  const admin = server.client();
  await signUp(admin, email);
  await db.query(`insert into app.platform_admins (user_id, level) select id, $2 from app.users where email = $1`, [
    email,
    level,
  ]);
  server.deps.auth.factors.add(email);
  await ok(admin.post('/platform/login', { email, password: PASSWORD, totp: CODE }));
  return admin;
}

describe('plan limits', () => {
  it('keeps the kitchen screen, gateway UPI and the full reports for Professional and up', async () => {
    const r = await newRestaurant(server.client);
    const id = r.me.restaurant.id;
    await onPlan(id, 'basic');
    const range = `branch_id=${r.branchId}&from=2026-12-01&to=2026-12-01`;

    const kitchen = await r.owner.post(`/kitchen/tickets/${ID}/advance`, { to: 'ready', item_ids: null });
    expect(kitchen).toMatchObject({
      status: 403,
      code: 'PLAN_FEATURE',
      body: { error: { details: { feature: 'kitchen_display' } } },
    });
    expect(
      (await r.owner.post('/devices/enrolment-codes', { name: 'Pass', kind: 'kds', branch_id: r.branchId })).code,
    ).toBe('PLAN_FEATURE');
    expect((await r.owner.post('/payment-accounts', { provider: 'fake', key_id: 'k', key_secret: 's' })).code).toBe(
      'PLAN_FEATURE',
    );
    expect((await ok(r.owner.get('/payment-gateway'))).provider).toBeNull();
    expect((await r.owner.get(`/reports/items?${range}`)).code).toBe('PLAN_FEATURE');
    await ok(r.owner.get(`/reports/sales?${range}`));
    await ok(r.owner.get(`/reports/gst?${range}`));
    // Billing never depends on the plan.
    await ok(r.owner.post('/devices/enrolment-codes', { name: 'Till', kind: 'pos', branch_id: r.branchId }));
    expect((await ok(r.owner.get('/auth/me'))).subscription.entitlements).toMatchObject({
      kitchen_display: false,
      all_reports: false,
    });

    await onPlan(id, 'professional');
    await ok(r.owner.post('/devices/enrolment-codes', { name: 'Pass', kind: 'kds', branch_id: r.branchId }));
    await ok(r.owner.get(`/reports/items?${range}`));
    // Past the plan check: the ticket itself is what is missing now.
    expect((await r.owner.post(`/kitchen/tickets/${ID}/advance`, { to: 'ready', item_ids: null })).code).not.toMatch(
      /^PLAN_/,
    );
  });

  it('stops paid features when the plan ends, but never the records', async () => {
    const r = await newRestaurant(server.client);
    await onPlan(r.me.restaurant.id, 'premium', 'restricted');
    const range = `branch_id=${r.branchId}&from=2026-12-01&to=2026-12-01`;
    expect(await r.owner.post(`/kitchen/tickets/${ID}/advance`, { to: 'ready', item_ids: null })).toMatchObject({
      status: 403,
      code: 'PLAN_ENDED',
    });
    for (const name of ['sales', 'items', 'leakage', 'gst']) await ok(r.owner.get(`/reports/${name}?${range}`));
    expect((await ok(r.owner.get('/auth/me'))).subscription).toMatchObject({
      status: 'restricted',
      entitlements: { kitchen_display: false, gateway_payments: false, all_reports: true },
    });
  });
});

describe('renewal reminders', () => {
  it('writes to the owner 7, 3 and 1 days before, once each, and stops after a renewal', async () => {
    const r = await newRestaurant(server.client, 'Reminded Dhaba');
    const id = r.me.restaurant.id;
    const end = new Date(Date.now() + 10 * DAY);
    await db.query(`update app.subscriptions set current_period_end = $2 where restaurant_id = $1`, [id, end]);
    const outbox: Mail[] = [];
    const mine = async (at: number) => {
      outbox.length = 0;
      await drain(async (mail) => void outbox.push(mail), new Date(end.getTime() - at));
      return outbox.filter((m) => m.to === r.email);
    };

    expect(await mine(8 * DAY)).toEqual([]);
    const [week] = await mine(6.5 * DAY);
    expect(week).toMatchObject({ subject: 'Your free trial of Reminded Dhaba ends in 7 days' });
    expect(week?.body).toContain('Billing, your reports and your data stay available');
    expect(await mine(5 * DAY)).toEqual([]); // the 7-day one went already
    expect((await mine(2.5 * DAY)).map((m) => m.subject)).toEqual(['Your free trial of Reminded Dhaba ends in 3 days']);
    expect((await mine(0.5 * DAY)).map((m) => m.subject)).toEqual(['Your free trial of Reminded Dhaba ends in 1 day']);
    expect(await mine(0.4 * DAY)).toEqual([]);

    // The owner sees what was sent, under Settings.
    const subscription: MySubscription = await ok(r.owner.get('/subscription'));
    expect(subscription.reminders.map((m) => m.kind).sort()).toEqual(['expiry_1', 'expiry_3', 'expiry_7']);
    expect(subscription.reminders.every((m) => m.sent_at)).toBe(true);

    // A failed send is kept with its error; a renewed plan needs no reminder.
    await db.query(
      `update app.subscriptions set current_period_end = now() + interval '2 days' where restaurant_id = $1`,
      [id],
    );
    await drain(async (mail) => {
      if (mail.to === r.email) throw new Error('Mailbox full');
    });
    const failed = (await ok(r.owner.get('/subscription'))).reminders.find((m: { error: string }) => m.error);
    expect(failed).toMatchObject({ kind: 'expiry_3', sent_at: null, error: 'Mailbox full' });

    await db.query(
      `update app.subscriptions set current_period_end = now() + interval '6 days' where restaurant_id = $1`,
      [id],
    );
    const { rows } = await db.query(
      `insert into app.reminders (restaurant_id, subscription_id, kind, period_end, to_email, subject, body)
       select restaurant_id, id, 'expiry_7', current_period_end - interval '1 hour', $2, 'old', 'old'
       from app.subscriptions where restaurant_id = $1 returning id`,
      [id, r.email],
    );
    outbox.length = 0;
    await drain(async (mail) => void outbox.push(mail));
    expect(outbox.filter((m) => m.to === r.email).map((m) => m.subject)).toEqual([
      'Your free trial of Reminded Dhaba ends in 6 days',
    ]);
    const old = await db.query('select sent_at from app.reminders where id = $1', [rows[0].id]);
    expect(old.rows[0].sent_at).toBeNull();
  });
});

describe('support', () => {
  it('carries a ticket both ways, and lets support look only while the owner allows it', async () => {
    const r = await newRestaurant(server.client, 'Ticket Cafe');
    const admin = await superAdmin('support');
    const opened = await ok(
      r.owner.post('/support/tickets', { subject: 'Printer stopped', body: 'The bill printer prints nothing.' }),
    );
    const ticketId = opened.ticket.id;
    expect(opened.ticket).toMatchObject({ status: 'open', messages_count: 1, last_from_platform: false });

    const today: PlatformToday = await ok(admin.get('/platform/today'));
    expect(today.tickets.find((t) => t.id === ticketId)).toMatchObject({
      restaurant_name: 'Ticket Cafe',
      subject: 'Printer stopped',
    });
    const reply = await ok(
      admin.post(`/platform/tickets/${ticketId}/messages`, { body: 'Please turn it off and on again.' }),
    );
    expect(reply.ticket).toMatchObject({ status: 'waiting', last_from_platform: true });
    const seen = await ok(r.owner.get(`/support/tickets/${ticketId}`));
    expect(seen.messages.map((m: { from_platform: boolean }) => m.from_platform)).toEqual([false, true]);
    expect(seen.messages[1].author_name).toMatch(/, support$/);
    await ok(r.owner.post(`/support/tickets/${ticketId}/messages`, { body: 'It works now. Thank you.' }));
    await ok(r.owner.put(`/support/tickets/${ticketId}/status`, { status: 'resolved' }));
    const resolved: SupportTicket[] = (await ok(admin.get('/platform/tickets?status=resolved'))).tickets;
    expect(resolved.find((t) => t.id === ticketId)).toMatchObject({ messages_count: 3 });

    // Another restaurant's ticket is not there to see.
    const other = await newRestaurant(server.client);
    expect((await other.owner.get(`/support/tickets/${ticketId}`)).status).toBe(404);

    const view = `/platform/restaurants/${r.me.restaurant.id}/support-view`;
    expect((await admin.get(view)).code).toBe('NO_SUPPORT_ACCESS');
    await ok(r.owner.post('/support/access', { reason: 'Printer ticket', hours: 2 }));
    expect((await r.owner.post('/support/access', { reason: 'Again', hours: 1 })).code).toBe('ACCESS_ALREADY_GIVEN');
    expect((await r.owner.post('/support/access', { reason: 'Too long', hours: 25 })).status).toBe(400);
    const { entries } = await ok(admin.get(view));
    expect(entries.map((e: { action: string }) => e.action)).toContain('support.access_given');
    const audit = (await ok(r.owner.get('/audit-logs?limit=5'))).entries;
    expect(audit[0]).toMatchObject({ actor_type: 'platform', action: 'support.viewed' });

    const { access } = await ok(r.owner.get('/support/access'));
    expect(access[0]).toMatchObject({
      reason: 'Printer ticket',
      granted_by: r.me.staff.display_name,
      revoked_at: null,
    });
    await ok(r.owner.delete(`/support/access/${access[0].id}`));
    expect((await admin.get(view)).code).toBe('NO_SUPPORT_ACCESS');
  });
});

describe('Super Admin operations', () => {
  it('records a renewal, keeps the price of an existing version, and shows it all in analytics and audit', async () => {
    const r = await newRestaurant(server.client, 'Renewing Bistro');
    const id = r.me.restaurant.id;
    const owner = await superAdmin('owner');
    const support = await superAdmin('support');

    const profile: PlatformProfile = await ok(owner.get(`/platform/restaurants/${id}`));
    expect(profile.onboarding).toMatchObject({ tables: 0, dishes: 0, owner_email: r.email, first_bill_at: null });
    expect(profile.restaurant).toMatchObject({ subscription_status: 'trialing', plan_key: 'professional' });
    expect((await ok(owner.get('/platform/restaurants?filter=trialing&search=renewing'))).restaurants).toHaveLength(1);
    expect((await ok(owner.get('/platform/restaurants?filter=active&search=renewing'))).restaurants).toHaveLength(0);

    const end = new Date(Date.parse(profile.restaurant.current_period_end as string) + 365 * DAY).toISOString();
    const payment = {
      plan_key: 'premium',
      interval: 'year',
      amount_paise: 2_399_900,
      tax_paise: 431_982,
      method: 'bank_transfer',
      reference: `NEFT-${crypto.randomUUID().slice(0, 8)}`,
      period_end: end,
    };
    expect((await support.post(`/platform/restaurants/${id}/payments`, payment)).status).toBe(403);
    expect(
      (await owner.post(`/platform/restaurants/${id}/payments`, { ...payment, period_end: new Date().toISOString() }))
        .code,
    ).toBe('INVALID_INPUT');
    await ok(owner.post(`/platform/restaurants/${id}/payments`, payment));
    expect((await owner.post(`/platform/restaurants/${id}/payments`, payment)).code).toBe('PAYMENT_RECORDED');

    const mine: MySubscription = await ok(r.owner.get('/subscription'));
    expect(mine).toMatchObject({ status: 'active', plan_key: 'premium', interval: 'year', current_period_end: end });
    expect(mine.payments).toMatchObject([{ amount_paise: 2_399_900, method: 'bank_transfer', period_end: end }]);
    expect(mine.current_period_start).toBe(profile.restaurant.current_period_end);
    expect((await r.owner.get('/subscription')).status).toBe(200);

    const audit = (await ok(owner.get(`/platform/audit?restaurant_id=${id}`))).entries;
    expect(audit[0]).toMatchObject({ action: 'subscription.paid', restaurant_name: 'Renewing Bistro' });
    expect(audit[0].after).toMatchObject({ plan: 'premium', status: 'active', amount_paise: 2_399_900 });

    // A price change is a new version; this restaurant keeps the one it paid for.
    const before: PlatformPlan[] = (await ok(owner.get('/platform/plan-versions'))).plans;
    const premium = before.find((p) => p.key === 'premium') as PlatformPlan;
    expect((await support.post('/platform/plans/premium/versions', { ...premium, entitlements: {} })).status).toBe(403);
    const { version } = await ok(
      owner.post('/platform/plans/premium/versions', {
        name: premium.name,
        monthly_paise: premium.monthly_paise + 10_000,
        annual_paise: premium.annual_paise + 100_000,
        entitlements: { max_devices: 25 },
      }),
    );
    expect(version).toBe(premium.version + 1);
    const after: PlatformPlan[] = (await ok(owner.get('/platform/plan-versions'))).plans;
    const latest = after.find((p) => p.key === 'premium' && p.version === version) as PlatformPlan;
    expect(latest.entitlements).toEqual({ ...premium.entitlements, max_devices: 25 });
    expect(latest.restaurants).toBe(0);
    expect((await ok(r.owner.get('/auth/me'))).subscription.plan_name).toBe('Premium');
    await ok(
      owner.post(`/platform/restaurants/${id}/payments`, {
        ...payment,
        reference: null,
        period_end: new Date(Date.parse(end) + 365 * DAY).toISOString(),
      }),
    );
    const { rows } = await db.query(
      `select p.version from app.subscriptions s join app.plans p on p.id = s.plan_id where s.restaurant_id = $1`,
      [id],
    );
    expect(rows[0].version).toBe(premium.version);

    const analytics: PlatformAnalytics = await ok(owner.get('/platform/analytics'));
    expect(analytics.mrr_paise).toBeGreaterThan(0);
    expect(analytics.by_plan.find((p) => p.plan_key === 'premium')?.count).toBeGreaterThan(0);
    expect(analytics.collected.at(-1)?.amount_paise).toBeGreaterThanOrEqual(2 * 2_399_900);

    // Super Admin never reads what a restaurant sold.
    const platform = connect(testUrl('app_platform'), 1);
    const sales = await sql`select count(*) from app.bills`.execute(platform).catch((e: Error) => e);
    await platform.destroy();
    expect(String((sales as Error).message)).toMatch(/permission denied/);
  });
});
