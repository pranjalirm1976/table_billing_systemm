// Getting a restaurant ready for its first evening, and taking all its data out again.
// The checklist is worked out from what exists; only what software cannot see (no GST
// registration, a backup connection) is ticked by hand and kept in the branch's settings.
import { type Setup, type SetupStep, setupBody, setupQuery } from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { found } from '../../http/errors.ts';
import { staffRoute } from '../../http/routes.ts';
import { requireBranch } from '../../http/session.ts';
import { zip } from '../../http/zip.ts';

type Ticks = { no_gst?: boolean; backup_internet?: boolean; dismissed?: boolean };
const OPTIONAL: SetupStep[] = ['printer', 'qr'];

async function loadSetup(tx: Tx, branchId: string): Promise<Setup> {
  const exists = (table: string, where = sql``) =>
    sql<boolean>`exists (select 1 from ${sql.table(`app.${table}`)} where true ${where})`;
  const row = found(
    await tx
      .selectFrom('branches as b')
      .innerJoin('tax_registrations as r', 'r.id', 'b.tax_registration_id')
      .where('b.id', '=', branchId)
      .select([
        'b.address',
        'b.phone',
        'b.fssai_number',
        'b.upi_vpa',
        'b.qr_ordering_enabled',
        'b.settings',
        'r.gstin',
        exists('menu_items', sql`and deleted_at is null`).as('menu'),
        exists('dining_tables', sql`and deleted_at is null and branch_id = ${branchId}`).as('tables'),
        // Someone besides the owner who can sign in on a device.
        sql<boolean>`exists (select 1 from app.staff_members m join app.roles ro on ro.id = m.role_id
          where m.status = 'active' and m.pin_hash is not null and ro.key <> 'owner')`.as('staff'),
        exists('devices', sql`and revoked_at is null and kind <> 'print_agent' and branch_id = ${branchId}`).as(
          'device',
        ),
        exists('payment_accounts', sql`and is_active`).as('gateway'),
        exists('printers', sql`and branch_id = ${branchId}`).as('printer'),
        exists('orders', sql`and branch_id = ${branchId}`).as('first_order'),
        exists('bills', sql`and branch_id = ${branchId}`).as('first_bill'),
      ])
      .executeTakeFirst(),
    'This branch',
  );
  const ticks = ((row.settings as { onboarding?: Ticks } | null)?.onboarding ?? {}) as Ticks;
  const done: Record<SetupStep, boolean> = {
    business: Boolean(row.address && row.phone && row.fssai_number),
    gst: Boolean(row.gstin) || Boolean(ticks.no_gst),
    menu: row.menu,
    tables: row.tables,
    staff: row.staff,
    device: row.device,
    payments: Boolean(row.upi_vpa) || row.gateway,
    printer: row.printer,
    qr: row.qr_ordering_enabled,
    backup_internet: Boolean(ticks.backup_internet),
    first_order: row.first_order,
    first_bill: row.first_bill,
  };
  return {
    steps: (Object.keys(done) as SetupStep[]).map((key) => ({
      key,
      done: done[key],
      optional: OPTIONAL.includes(key),
    })),
    confirmed: { no_gst: Boolean(ticks.no_gst), backup_internet: Boolean(ticks.backup_internet) },
    dismissed: Boolean(ticks.dismissed),
  };
}

/**
 * What a restaurant takes with it: every record of its business, one spreadsheet per table.
 * Secrets (PIN and key hashes, tokens, gateway keys) stay behind.
 */
const EXPORTED = [
  'branches',
  'tax_registrations',
  'tax_groups',
  'tax_rates',
  'menu_categories',
  'menu_items',
  'item_variants',
  'modifier_groups',
  'modifier_options',
  'menu_item_modifier_groups',
  'branch_menu_items',
  'floor_areas',
  'dining_tables',
  'kitchen_stations',
  'printers',
  'roles',
  'staff_members',
  'staff_branches',
  'discounts',
  'customers',
  'table_sessions',
  'table_session_tables',
  'orders',
  'order_items',
  'order_item_modifiers',
  'order_item_cancellations',
  'service_requests',
  'kitchen_tickets',
  'bills',
  'bill_items',
  'bill_taxes',
  'bill_discounts',
  'payments',
  'refunds',
  'credit_notes',
  'credit_note_items',
  'cash_shifts',
  'cash_movements',
  'invoice_series',
  'feedback',
  'daily_branch_summary',
  'audit_logs',
  'subscriptions',
  'subscription_payments',
  'support_tickets',
  'support_messages',
] as const;
export const SECRET_COLUMN = /hash|secret|cipher|token|^pin_/;

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text =
    value instanceof Date ? value.toISOString() : typeof value === 'object' ? JSON.stringify(value) : String(value);
  // A cell that a spreadsheet would run as a formula is kept as text.
  const safe = typeof value === 'string' && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

async function exportTable(tx: Tx, table: string) {
  // From the catalogue, so an empty table still gets its header row.
  const { rows: names } = await sql<{ column_name: string }>`select column_name::text from information_schema.columns
    where table_schema = 'app' and table_name = ${table} order by ordinal_position`.execute(tx);
  const columns = names.map((n) => n.column_name).filter((c) => !SECRET_COLUMN.test(c));
  const { rows } = await sql<Record<string, unknown>>`select ${sql.join(columns.map((c) => sql.ref(c)))}
    from ${sql.table(`app.${table}`)}`.execute(tx);
  const lines = [columns.join(','), ...rows.map((row) => columns.map((c) => csvCell(row[c])).join(','))];
  return { rows: rows.length, csv: `﻿${lines.join('\r\n')}\r\n` };
}

const README = (name: string, when: string, counts: [string, number][]) =>
  `${name}: all records, exported ${when}\r\n\r\n` +
  'One spreadsheet (CSV, UTF-8) per kind of record. Money is in paise: divide by 100 for rupees.\r\n' +
  'Times are UTC. Ids join the files: for example bill_items.bill_id is bills.id.\r\n' +
  'Left out on purpose: PIN and key hashes, login tokens and payment gateway keys.\r\n\r\n' +
  counts.map(([file, n]) => `${file}: ${n} rows`).join('\r\n') +
  '\r\n';

export function setupRoutes(app: FastifyInstance, deps: Deps) {
  staffRoute(app, deps, {
    method: 'GET',
    url: '/setup',
    access: 'settings.manage',
    query: setupQuery,
    handler: async ({ tx, auth, query }) => {
      requireBranch(auth, query.branch_id);
      return loadSetup(tx, query.branch_id);
    },
  });

  staffRoute(app, deps, {
    method: 'PUT',
    url: '/setup',
    access: 'settings.manage',
    body: setupBody,
    handler: async ({ tx, auth, body }) => {
      requireBranch(auth, body.branch_id);
      const { branch_id, ...ticks } = body;
      await tx
        .updateTable('branches')
        .set({
          settings: sql`jsonb_set(settings, '{onboarding}',
            coalesce(settings->'onboarding', '{}') || ${JSON.stringify(ticks)}::jsonb)`,
        })
        .where('id', '=', branch_id)
        .execute();
      return loadSetup(tx, branch_id);
    },
  });

  staffRoute(app, deps, {
    method: 'GET',
    url: '/export',
    access: 'settings.manage',
    handler: async ({ tx, auth, reply, audit }) => {
      const restaurant = await tx
        .selectFrom('restaurants')
        .where('id', '=', auth.restaurantId)
        .select(['name', 'slug'])
        .executeTakeFirstOrThrow();
      const files: { name: string; data: string }[] = [];
      const counts: [string, number][] = [];
      for (const table of EXPORTED) {
        const { rows, csv } = await exportTable(tx, table);
        files.push({ name: `${table}.csv`, data: csv });
        counts.push([`${table}.csv`, rows]);
      }
      const when = new Date();
      files.unshift({ name: 'README.txt', data: README(restaurant.name, when.toISOString(), counts) });
      await audit({ action: 'data.exported', entity_type: 'restaurant', entity_id: auth.restaurantId });
      const date = when.toISOString().slice(0, 10);
      reply
        .type('application/zip')
        .header('Content-Disposition', `attachment; filename="${restaurant.slug}-${date}.zip"`);
      return zip(files, when);
    },
  });
}
