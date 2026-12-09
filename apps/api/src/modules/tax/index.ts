import {
  idParams,
  type TaxGroup,
  type TaxRate,
  taxGroupCreateBody,
  taxGroupUpdateBody,
  taxRateBody,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { z } from 'zod';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError, fieldError, found, unique } from '../../http/errors.ts';
import { staffRoute } from '../../http/routes.ts';

// Rates are dates and numbers that the owner enters. There is no rate in this code.

const NAME_TAKEN = ['tax_groups_restaurant_id_name_key', 'name', 'There is already a tax with this name'] as const;

export function taxRoutes(app: FastifyInstance, deps: Deps) {
  staffRoute(app, deps, {
    method: 'GET',
    url: '/tax-groups',
    access: 'menu.manage',
    handler: async ({ tx }) => ({ tax_groups: await loadGroups(tx) }),
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/tax-groups',
    access: 'settings.manage',
    body: taxGroupCreateBody,
    handler: async ({ tx, auth, body, audit }) => {
      const { rate, ...group } = body;
      // Two people adding the first tax at once would both see "no default yet".
      await lockGroups(tx, auth.restaurantId);
      const hasDefault = await tx
        .selectFrom('tax_groups')
        .where('is_default', '=', true)
        .select('id')
        .executeTakeFirst();
      const { id } = await unique(
        ...NAME_TAKEN,
        tx
          .insertInto('tax_groups')
          .values({ ...group, restaurant_id: auth.restaurantId, is_default: !hasDefault })
          .returning('id')
          .executeTakeFirstOrThrow(),
      );
      await insertRate(tx, auth.restaurantId, id, rate);
      await audit({
        action: 'tax.added',
        entity_type: 'tax_group',
        entity_id: id,
        after: { ...group, rate: describe(rate) },
      });
      return { tax_group: await loadGroup(tx, id) };
    },
  });

  staffRoute(app, deps, {
    method: 'PATCH',
    url: '/tax-groups/:id',
    access: 'settings.manage',
    params: idParams,
    body: taxGroupUpdateBody,
    handler: async ({ tx, auth, params, body, audit }) => {
      await lockGroups(tx, auth.restaurantId);
      const before = await loadGroup(tx, params.id);
      if (body.is_default) {
        await tx.updateTable('tax_groups').set({ is_default: false }).where('is_default', '=', true).execute();
      }
      if (Object.keys(body).length) {
        await unique(...NAME_TAKEN, tx.updateTable('tax_groups').set(body).where('id', '=', params.id).execute());
      }
      const after = await loadGroup(tx, params.id);
      const shown = ({ name, hsn_sac, is_default }: TaxGroup) => ({ name, hsn_sac, is_default });
      await audit({
        action: 'tax.changed',
        entity_type: 'tax_group',
        entity_id: params.id,
        before: shown(before),
        after: shown(after),
      });
      return { tax_group: after };
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/tax-groups/:id/rates',
    access: 'settings.manage',
    params: idParams,
    body: taxRateBody,
    handler: async ({ tx, auth, params, body, audit }) => {
      await lockGroups(tx, auth.restaurantId);
      const { name, current, planned } = await loadGroup(tx, params.id);
      if (planned) {
        throw new AppError(409, 'RATE_PLANNED', `${describe(planned)} is already planned. Withdraw it first.`);
      }
      if (current && body.effective_from <= (await today(tx))) {
        // Bills of today and before were made with the current rate.
        throw fieldError('effective_from', 'A new rate can start tomorrow at the earliest');
      }
      await tx
        .updateTable('tax_rates')
        .set({ effective_to: body.effective_from })
        .where('tax_group_id', '=', params.id)
        .where('effective_to', 'is', null)
        .execute();
      await insertRate(tx, auth.restaurantId, params.id, body);
      await audit({
        action: 'tax.rate_planned',
        entity_type: 'tax_group',
        entity_id: params.id,
        before: current && { name, rate: describe(current) },
        after: { name, rate: describe(body) },
      });
      return { tax_group: await loadGroup(tx, params.id) };
    },
  });

  staffRoute(app, deps, {
    method: 'DELETE',
    url: '/tax-groups/:id/latest-rate',
    access: 'settings.manage',
    params: idParams,
    handler: async ({ tx, auth, params, audit }) => {
      await lockGroups(tx, auth.restaurantId);
      const { name, current, planned, can_withdraw } = await loadGroup(tx, params.id);
      const latest = planned ?? current;
      if (!latest || !can_withdraw) {
        throw new AppError(409, 'RATE_IN_USE', 'This rate is in use. Plan a new one instead.');
      }
      await tx
        .deleteFrom('tax_rates')
        .where('tax_group_id', '=', params.id)
        .where('effective_from', '=', latest.effective_from)
        .execute();
      await tx
        .updateTable('tax_rates')
        .set({ effective_to: null })
        .where('tax_group_id', '=', params.id)
        .where('effective_to', '=', latest.effective_from)
        .execute();
      await audit({
        action: 'tax.rate_withdrawn',
        entity_type: 'tax_group',
        entity_id: params.id,
        before: { name, rate: describe(latest) },
      });
    },
  });
}

const lockGroups = (tx: Tx, restaurantId: string) =>
  sql`select pg_advisory_xact_lock(hashtextextended('taxes:' || ${restaurantId}::text, 0))`.execute(tx);

async function today(tx: Tx): Promise<string> {
  const { rows } = await sql<{ today: string }>`select (now() at time zone 'Asia/Kolkata')::date as today`.execute(tx);
  return rows[0]?.today ?? '';
}

const describe = (rate: TaxRate) => `${rate.kind.toUpperCase()} ${rate.rate_bps / 100}% from ${rate.effective_from}`;

async function insertRate(tx: Tx, restaurantId: string, groupId: string, rate: z.output<typeof taxRateBody>) {
  if (rate.kind === 'gst' && rate.rate_bps % 2) {
    throw fieldError('rate_bps', 'GST is split in two equal halves, so this rate is not possible');
  }
  const components =
    rate.kind === 'gst'
      ? ([
          ['cgst', rate.rate_bps / 2],
          ['sgst', rate.rate_bps / 2],
        ] as const)
      : ([['vat', rate.rate_bps]] as const);
  await tx
    .insertInto('tax_rates')
    .values(
      components.map(([component, rate_bps]) => ({
        restaurant_id: restaurantId,
        tax_group_id: groupId,
        component,
        rate_bps,
        effective_from: rate.effective_from,
      })),
    )
    .execute();
}

async function loadGroups(tx: Tx): Promise<TaxGroup[]> {
  const now = await today(tx);
  const groups = await tx
    .selectFrom('tax_groups')
    .where('is_active', '=', true)
    .orderBy('is_default', 'desc')
    .orderBy('name')
    .select(['id', 'name', 'hsn_sac', 'is_default'])
    .execute();
  const rates = await tx
    .selectFrom('tax_rates')
    .where((eb) => eb.or([eb('effective_to', 'is', null), eb('effective_to', '>', now)]))
    .groupBy(['tax_group_id', 'effective_from', 'effective_to'])
    .select([
      'tax_group_id',
      'effective_from',
      sql<number>`sum(rate_bps)::int`.as('rate_bps'),
      sql<'gst' | 'vat'>`case when bool_or(component = 'vat') then 'vat' else 'gst' end`.as('kind'),
      sql<boolean>`effective_to is null and (
        effective_from > ${now} or min(created_at) > now() - interval '24 hours')`.as('can_withdraw'),
    ])
    .execute();
  return groups.map((group) => {
    const pick = (started: boolean): TaxRate | null => {
      const rate = rates.find((r) => r.tax_group_id === group.id && r.effective_from <= now === started);
      return rate ? { kind: rate.kind, rate_bps: rate.rate_bps, effective_from: rate.effective_from } : null;
    };
    return {
      ...group,
      current: pick(true),
      planned: pick(false),
      can_withdraw: rates.some((r) => r.tax_group_id === group.id && r.can_withdraw),
    };
  });
}

const loadGroup = async (tx: Tx, id: string) =>
  found(
    (await loadGroups(tx)).find((g) => g.id === id),
    'This tax',
  );
