import { readdirSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { gstinCheckCharacter, taxRegistrationBody } from '@pos/contracts';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect } from '../src/db/index.ts';
import { testUrl } from './global-setup.ts';
import { CODE, newEmail, newRestaurant, ORIGIN, ok, ownerSql, PASSWORD, signUp, startApp } from './helpers.ts';

let server: Awaited<ReturnType<typeof startApp>>;
const db = ownerSql();
beforeAll(async () => {
  server = await startApp();
});
afterAll(async () => {
  await db.end();
  await server.stop();
});

describe('repeated requests', () => {
  it('runs a request once when it is sent five times at once', async () => {
    const r = await newRestaurant(server.client);
    const body = { display_name: 'Ravi', role_id: r.role('waiter'), branch_ids: [r.branchId], pin: '4821' };
    const key = { 'idempotency-key': crypto.randomUUID() };
    const answers = await Promise.all([1, 2, 3, 4, 5].map(() => r.owner.post('/staff', body, key)));
    expect(answers.map((a) => a.status)).toEqual([201, 201, 201, 201, 201]);
    expect(new Set(answers.map((a) => a.body.staff.id)).size).toBe(1);
    expect((await ok(r.owner.get('/staff'))).staff).toHaveLength(2);
    const changed = await r.owner.post('/staff', { ...body, display_name: 'Someone else' }, key);
    expect(changed.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('forgets the key of a request that failed', async () => {
    const r = await newRestaurant(server.client);
    const key = { 'idempotency-key': crypto.randomUUID() };
    const body = { display_name: 'Ravi', role_id: crypto.randomUUID(), branch_ids: [], pin: '4821' };
    expect((await r.owner.post('/staff', body, key)).status).toBe(404);
    expect((await r.owner.post('/staff', { ...body, role_id: r.role('waiter') }, key)).status).toBe(201);
  });

  it('insists on a key', async () => {
    const r = await newRestaurant(server.client);
    const response = await r.owner.post('/auth/logout', undefined, { 'idempotency-key': '' });
    expect(response.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });
});

describe('settings and history', () => {
  it('records who changed what', async () => {
    const r = await newRestaurant(server.client);
    await ok(r.owner.patch(`/branches/${r.branchId}`, { address: 'FC Road, Pune', business_day_start: '05:30' }));
    const { entries } = await ok(r.owner.get('/audit-logs?limit=1'));
    expect(entries[0]).toMatchObject({
      action: 'branch.changed',
      actor_name: r.me.staff.display_name,
      before: { address: null, business_day_start: '04:00' },
      after: { address: 'FC Road, Pune', business_day_start: '05:30' },
    });
    const older = (await ok(r.owner.get(`/audit-logs?before=${entries[0].id}`))).entries as { id: string }[];
    expect(older.length).toBeGreaterThan(0);
    expect(older.every((e) => Number(e.id) < Number(entries[0].id))).toBe(true);
  });

  it('keeps PINs out of the history', async () => {
    const r = await newRestaurant(server.client);
    const id = await r.addWithPin('waiter', '7391');
    await ok(r.owner.put(`/staff/${id}/pin`, { pin: '8264' }));
    const { rows } = await db.query(
      `select before, after from app.audit_logs where restaurant_id = $1 and entity_id = $2`,
      [r.me.restaurant.id, id],
    );
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toMatch(/7391|8264|argon/);
  });

  it('checks GST details', async () => {
    expect(gstinCheckCharacter('27AAPFU0939F1Z')).toBe('V'); // a published sample number
    const base = { scheme: 'regular', legal_name: 'UFO', state_code: '27' };
    const valid = (gstin: string | null, more = {}) =>
      taxRegistrationBody.safeParse({ ...base, gstin, ...more }).success;
    expect(valid('27aapfu0939f1zv')).toBe(true);
    expect(valid('27AAPFU0939F1ZW')).toBe(false); // typing mistake
    expect(valid('27AAPFU0939F1ZV', { state_code: '29' })).toBe(false);
    expect(valid('')).toBe(false);
    expect(valid(null, { scheme: 'unregistered' })).toBe(true);

    const r = await newRestaurant(server.client);
    const path = `/tax-registrations/${r.me.branches[0]?.tax_registration_id}`;
    const saved = await ok(r.owner.put(path, { ...base, gstin: '27AAPFU0939F1ZV' }));
    expect(saved.tax_registration.scheme).toBe('regular');
  });
});

type Message = { event: string; id: number; data: { type?: string }; at: number };

/** Reads a live stream the way a browser does. */
async function listen(base: string, path: string, cookies: Record<string, string>, headers = {}) {
  const abort = new AbortController();
  const cookie = Object.entries(cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
  const response = await fetch(`${base}/v1${path}`, {
    signal: abort.signal,
    headers: { origin: ORIGIN, cookie, ...headers },
  });
  const messages: Message[] = [];
  const read = async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body ?? []) {
      buffer += decoder.decode(chunk, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        const field = (name: string) => part.match(new RegExp(`^${name}: (.*)$`, 'm'))?.[1] ?? '';
        messages.push({
          event: field('event'),
          id: Number(field('id')),
          data: JSON.parse(field('data')),
          at: Date.now(),
        });
      }
    }
  };
  const reading = response.ok ? read().catch(() => {}) : Promise.resolve();
  return {
    status: response.status,
    messages,
    changes: () => messages.filter((m) => m.event === 'change'),
    stop: async () => {
      abort.abort();
      await reading;
    },
  };
}

describe('live updates', () => {
  let base: string;
  beforeAll(async () => {
    await server.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(server.app.server.address() as AddressInfo).port}`;
  });

  it('reaches a second screen in under a second, and only in the same restaurant', async () => {
    const [a, b] = [await newRestaurant(server.client), await newRestaurant(server.client)];
    const screen = await listen(base, `/branches/${a.branchId}/events`, a.owner.cookies);
    const other = await listen(base, `/branches/${b.branchId}/events`, b.owner.cookies);
    const start = Date.now();
    await ok(a.owner.patch(`/branches/${a.branchId}`, { phone: '020 1234' }));
    await expect.poll(() => screen.changes().length, { timeout: 2000, interval: 10 }).toBe(1);
    expect((screen.changes()[0]?.at ?? 0) - start).toBeLessThan(1000);
    expect(screen.changes()[0]?.data.type).toBe('settings.changed');
    expect(other.changes()).toEqual([]);
    const foreign = await listen(base, `/branches/${a.branchId}/events`, b.owner.cookies);
    expect(foreign.status).toBe(404);
    await Promise.all([screen.stop(), other.stop(), foreign.stop()]);
  });

  it('delivers everything once and in order, across a break', async () => {
    const r = await newRestaurant(server.client);
    const twentyChanges = () =>
      Promise.all(
        Array.from({ length: 20 }, (_, i) => ok(r.owner.patch(`/branches/${r.branchId}`, { phone: `${i}` }))),
      );
    const path = `/branches/${r.branchId}/events`;
    const first = await listen(base, path, r.owner.cookies);
    await twentyChanges();
    await expect.poll(() => first.changes().length).toBe(20);
    await first.stop();
    await twentyChanges(); // nobody is listening
    const second = await listen(base, path, r.owner.cookies, { 'last-event-id': '20' });
    await twentyChanges();
    await expect.poll(() => second.changes().length).toBe(40);
    const ids = [...first.changes(), ...second.changes()].map((m) => m.id);
    expect(ids).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    await second.stop();
  });

  it('asks for a reload when the missed events are gone', async () => {
    const r = await newRestaurant(server.client);
    for (let i = 0; i < 3; i++) await ok(r.owner.patch(`/branches/${r.branchId}`, { phone: `${i}` }));
    await db.query(`delete from app.domain_events where branch_id = $1 and seq < 3`, [r.branchId]);
    const after = (seq: number) => ok(r.owner.get(`/branches/${r.branchId}/changes?after=${seq}`));
    expect(await after(0)).toMatchObject({ reset: true, last_seq: 3 });
    expect(await after(2)).toMatchObject({ reset: false, events: [{ seq: 3 }] });
    expect(await after(99)).toMatchObject({ reset: true });
    const screen = await listen(base, `/branches/${r.branchId}/events`, r.owner.cookies, { 'last-event-id': '1' });
    await expect.poll(() => screen.messages.at(-1)?.event).toBe('reset');
    await screen.stop();
  });
});

describe('housekeeping', () => {
  it('changes a subscription only after 04:00 India time, with a week of grace', async () => {
    const r = await newRestaurant(server.client);
    const id = r.me.restaurant.id;
    const worker = connect(testUrl('app_worker'), 1);
    const set = (status: string) =>
      db.query(
        `update app.subscriptions set status = $2, grace_until = null, current_period_start = '2026-01-01',
           current_period_end = '2026-03-10 20:00+05:30' where restaurant_id = $1`,
        [id, status],
      );
    const at = async (time: string) => {
      await sql`select app.run_maintenance(${time}::timestamptz)`.execute(worker);
      const { rows } = await db.query('select status from app.subscriptions where restaurant_id = $1', [id]);
      return rows[0].status;
    };
    await set('active');
    expect(await at('2026-03-10 23:30+05:30')).toBe('active'); // dinner service goes on
    expect(await at('2026-03-11 03:59+05:30')).toBe('active');
    expect(await at('2026-03-11 04:00+05:30')).toBe('past_due');
    expect(await at('2026-03-17 23:00+05:30')).toBe('past_due');
    expect(await at('2026-03-18 04:00+05:30')).toBe('restricted');
    const { entitlements } = (await ok(r.owner.get('/auth/me'))).subscription;
    expect(entitlements).toMatchObject({ qr_ordering: false, max_devices: 8 });
    await set('trialing');
    expect(await at('2026-03-10 23:30+05:30')).toBe('trialing');
    expect(await at('2026-03-11 04:00+05:30')).toBe('restricted');
    await worker.destroy();
  });
});

describe('Super Admin', () => {
  it('needs a second factor, and can suspend and change plans with a trace', async () => {
    const r = await newRestaurant(server.client, 'Watched Place');
    const email = newEmail('admin');
    const admin = server.client();
    await signUp(admin, email);
    await db.query(
      `insert into app.platform_admins (user_id, level) select id, 'owner' from app.users where email = $1`,
      [email],
    );
    const login = { email, password: PASSWORD };
    expect((await admin.post('/platform/login', login)).code).toBe('TOTP_SETUP_REQUIRED');
    server.deps.auth.factors.add(email);
    await ok(admin.post('/platform/login', { ...login, totp: CODE }));

    expect((await ok(admin.get('/platform/restaurants?search=watched'))).restaurants).toMatchObject([
      { name: 'Watched Place', plan_key: 'professional', subscription_status: 'trialing' },
    ]);
    expect((await ok(admin.get('/platform/restaurants?search=%25'))).restaurants).toEqual([]);

    const path = `/platform/restaurants/${r.me.restaurant.id}`;
    await ok(
      admin.put(`${path}/subscription`, {
        plan_key: 'premium',
        status: 'active',
        interval: 'year',
        current_period_end: new Date(Date.now() + 365 * 86_400_000).toISOString(),
        reason: 'Paid by bank transfer',
      }),
    );
    expect((await ok(r.owner.get('/auth/me'))).subscription).toMatchObject({ status: 'active', plan_name: 'Premium' });
    expect((await ok(r.owner.get('/audit-logs?limit=1'))).entries[0]).toMatchObject({
      actor_type: 'platform',
      action: 'subscription.changed',
      reason: 'Paid by bank transfer',
    });

    const { client: device } = await r.enrol();
    await ok(admin.put(`${path}/status`, { status: 'suspended', reason: 'Fraud report' }));
    expect((await r.owner.get('/auth/me')).status).toBe(401);
    expect((await device.get('/device')).status).toBe(401);
    await ok(admin.put(`${path}/status`, { status: 'active', reason: 'Resolved' }));
    expect((await r.owner.get('/auth/me')).status).toBe(200);

    await ok(admin.post('/platform/logout'));
    expect((await admin.get('/platform/me')).status).toBe(401);
  });
});

describe('structure of the code', () => {
  it('imports other modules only through their index.ts', () => {
    const root = new URL('../src/', import.meta.url);
    const wrong = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .map((file) => file.replaceAll('\\', '/'))
      .filter((file) => file.endsWith('.ts'))
      .flatMap((file) =>
        [...readFileSync(new URL(file, root), 'utf8').matchAll(/from '(\.[^']+)'/g)]
          .map((match) => new URL(match[1] ?? '', new URL(file, root)).href.slice(root.href.length))
          .filter((target) => {
            const module = target.match(/^modules\/([^/]+)\//)?.[1];
            return module && target !== `modules/${module}/index.ts` && !file.startsWith(`modules/${module}/`);
          })
          .map((target) => `${file} imports ${target}`),
      );
    expect(wrong).toEqual([]);
  });
});
