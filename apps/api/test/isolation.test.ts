// The tests that must never be skipped: one restaurant cannot reach another's data.
import { PERMISSIONS } from '@pos/contracts';
import { sql } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '../src/db/index.ts';
import { newRestaurant, ok, ownerSql, PASSWORD, startApp } from './helpers.ts';

let server: Awaited<ReturnType<typeof startApp>>;
let db: pg.Pool;
let a: Awaited<ReturnType<typeof newRestaurant>>;
let b: Awaited<ReturnType<typeof newRestaurant>>;
const inB: Record<string, string> = {};

beforeAll(async () => {
  server = await startApp();
  db = ownerSql();
  a = await newRestaurant(server.client, 'Restaurant A');
  b = await newRestaurant(server.client, 'Restaurant B');
  inB.staff = await b.addWithPin('waiter');
  inB.devices = (await b.enrol()).id;
  inB.branches = b.branchId;
  inB['tax-registrations'] = b.me.branches[0]?.tax_registration_id ?? '';

  // B also gets a row in every table the API does not write yet.
  const id = b.me.restaurant.id;
  await db.query(`insert into app.support_tickets (restaurant_id, subject) values ($1, 'Help')`, [id]);
  await db.query(
    `insert into app.support_messages (restaurant_id, ticket_id, from_platform, author_name, body)
     select $1, id, false, 'B', 'Hello' from app.support_tickets where restaurant_id = $1`,
    [id],
  );
  await db.query(
    `insert into app.support_access_grants (restaurant_id, granted_by_staff_id, reason, expires_at)
     values ($1, $2, 'Help', now() + interval '1 hour')`,
    [id, inB.staff],
  );
  await db.query(
    `insert into app.subscription_payments
       (restaurant_id, subscription_id, amount_paise, status, period_start, period_end)
     select $1, id, 100, 'succeeded', now(), now() from app.subscriptions where restaurant_id = $1`,
    [id],
  );
  await db.query(`insert into app.platform_usage_daily (restaurant_id, usage_date) values ($1, current_date)`, [id]);
  await db.query(
    `insert into app.branch_counters (restaurant_id, branch_id, business_date, kind, value)
     values ($1, $2, current_date, 'order', 1)`,
    [id, b.branchId],
  );
});
afterAll(async () => {
  await db.end();
  await server.stop();
});

const tenantTables = async () =>
  (
    await db.query<{ name: string; tenant_column: string }>(
      `select c.relname as name, case c.relname when 'restaurants' then 'id' else 'restaurant_id' end as tenant_column
       from pg_class c
       where c.relnamespace = 'app'::regnamespace and c.relkind in ('r', 'p')
         and (c.relname = 'restaurants' or exists (
           select 1 from pg_attribute where attrelid = c.oid and attname = 'restaurant_id' and not attisdropped))`,
    )
  ).rows;

describe('database structure', () => {
  const none = async (query: string) => expect((await db.query(query)).rows).toEqual([]);

  it('protects every table with row level security', () =>
    none(`select relname from pg_class
          where relnamespace = 'app'::regnamespace and relkind in ('r', 'p') and not relrowsecurity`));

  it('gives every view the rights of its caller', () =>
    none(`select relname from pg_class
          where relnamespace = 'app'::regnamespace and relkind in ('v', 'm')
            and not coalesce(reloptions @> array['security_invoker=true'], false)`));

  it('includes the restaurant in every foreign key between restaurant tables', () =>
    none(`select conrelid::regclass::text, conname from pg_constraint c
          where contype = 'f' and connamespace = 'app'::regnamespace and cardinality(conkey) = 1
            and exists (select 1 from pg_attribute where attrelid = c.confrelid and attname = 'restaurant_id')`));

  it('locks down functions that bypass row level security', () =>
    none(`select proname from pg_proc where pronamespace = 'app'::regnamespace and prosecdef
            and (proconfig is null or not proconfig @> array['search_path=""']
                 or has_function_privilege('public', oid, 'execute'))`));

  it('lets no application role bypass the rules', () =>
    none(`select rolname from pg_roles where rolname like 'app\\_%' and (rolbypassrls or rolsuper)`));

  it('knows the same permissions as the code', async () => {
    const { rows } = await db.query('select key from app.permissions');
    expect(rows.map((r) => r.key).sort()).toEqual([...PERMISSIONS].sort());
  });
});

describe('restaurant A against the data of B', () => {
  it('reads nothing from any table', async () => {
    for (const { name, tenant_column } of await tenantTables()) {
      const exists = await db.query(`select 1 from app.${name} where ${tenant_column} = $1 limit 1`, [
        b.me.restaurant.id,
      ]);
      expect(exists.rowCount, `the test needs a row of B in ${name}`).toBe(1);
      const seen = await withTenant(server.deps.db, a.me.restaurant.id, (tx) =>
        sql`select 1 from ${sql.table(`app.${name}`)}
            where ${sql.ref(tenant_column)} = ${b.me.restaurant.id}`.execute(tx),
      );
      expect(seen.rows, name).toEqual([]);
    }
  });

  it('reads nothing without a tenant', async () => {
    for (const { name } of await tenantTables()) {
      const seen = await sql`select 1 from ${sql.table(`app.${name}`)} limit 1`.execute(server.deps.db);
      expect(seen.rows, name).toEqual([]);
    }
  });

  it('cannot write into B, or link its own rows to B', async () => {
    const insert = (restaurant: string, branch: string) =>
      withTenant(server.deps.db, a.me.restaurant.id, (tx) =>
        sql`insert into app.branch_counters (restaurant_id, branch_id, business_date, kind, value)
            values (${restaurant}, ${branch}, '2030-01-01', 'order', 1)`.execute(tx),
      );
    await expect(insert(b.me.restaurant.id, b.branchId)).rejects.toThrow('row-level security');
    await expect(insert(a.me.restaurant.id, b.branchId)).rejects.toThrow('foreign key');
  });

  it('gets "not found" from every endpoint that takes an id', async () => {
    const bodies: Record<string, object> = {
      'PATCH /v1/staff/:id': { display_name: 'Taken over' },
      'PUT /v1/staff/:id/pin': { pin: '4821' },
      'PATCH /v1/branches/:id': { name: 'Taken over' },
      'PUT /v1/tax-registrations/:id': { scheme: 'unregistered', gstin: null, legal_name: 'X', state_code: '27' },
    };
    // Taken from the running app, so a new endpoint is covered (or fails here) by itself.
    const targets = server.routes.filter(
      (r) => r.url.includes('/:') && r.method !== 'HEAD' && !r.access.startsWith('platform'),
    );
    expect(targets.length).toBeGreaterThan(5);
    for (const { method, url } of targets) {
      const id = inB[url.split('/')[2] ?? ''];
      if (!id) throw new Error(`The test needs an id of B for ${url}`);
      const path = url.replace('/v1', '').replace(':id', id) + (url.endsWith('/changes') ? '?after=0' : '');
      const response = await a.owner.send(method, path, bodies[`${method} ${url}`]);
      expect(response.status, `${method} ${url}`).toBe(404);
    }
    expect((await ok(b.owner.get('/auth/me'))).branches[0].name).toBe('Main');
  });

  it('cannot hire into a branch or role of B', async () => {
    const person = { display_name: 'Spy', pin: '4821' };
    const branch = await a.owner.post('/staff', { ...person, role_id: a.role('waiter'), branch_ids: [b.branchId] });
    const role = await a.owner.post('/staff', { ...person, role_id: b.role('waiter'), branch_ids: [a.branchId] });
    expect([branch.status, role.status]).toEqual([404, 404]);
  });

  it('sees only its own staff, devices and history', async () => {
    const lists = ['/staff', '/devices', '/audit-logs', '/tax-registrations'].map((path) => ok(a.owner.get(path)));
    const all = JSON.stringify(await Promise.all(lists));
    for (const secret of [inB.staff, inB.devices, 'Restaurant B']) expect(all).not.toContain(secret);
  });
});

describe('limits of each database role', () => {
  it('stops a restaurant from changing its own plan, status or history', async () => {
    const run = (statement: string) =>
      withTenant(server.deps.db, a.me.restaurant.id, (tx) => sql.raw(statement).execute(tx));
    for (const statement of [
      `update app.subscriptions set status = 'active'`,
      `update app.restaurants set status = 'active'`,
      `update app.audit_logs set action = 'x'`,
      `delete from app.audit_logs`,
    ]) {
      await expect(run(statement), statement).rejects.toThrow('permission denied');
    }
    await expect(run('select app.start_trial()')).rejects.toThrow('TRIAL_ALREADY_USED');
  });

  it('keeps Super Admin away from what restaurants do', async () => {
    for (const table of ['staff_members', 'devices', 'domain_events', 'idempotency_keys']) {
      await expect(sql`select 1 from ${sql.table(`app.${table}`)}`.execute(server.deps.platformDb)).rejects.toThrow(
        'permission denied',
      );
    }
  });

  it('does not open Super Admin to restaurant staff', async () => {
    expect((await a.owner.get('/platform/restaurants')).status).toBe(401);
    const login = await a.owner.post('/platform/login', { email: a.email, password: PASSWORD });
    expect(login.code).toBe('WRONG_LOGIN');
  });
});
