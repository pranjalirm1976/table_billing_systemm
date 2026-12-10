// The restaurant list as Super Admin sees it: plan and status, nothing of the business.
import type { PlatformRestaurant } from '@pos/contracts';
import type { Tx } from '../../db/index.ts';
import { found } from '../../http/errors.ts';

export const latestPlans = (tx: Tx) =>
  tx
    .selectFrom('plans')
    .distinctOn('key')
    .orderBy('key')
    .orderBy('version', 'desc')
    .select(['id', 'key', 'name', 'monthly_paise', 'annual_paise']);

export const restaurants = (tx: Tx) =>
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
export const toRestaurant = (row: Row): PlatformRestaurant => ({
  ...row,
  created_at: row.created_at.toISOString(),
  current_period_end: row.current_period_end?.toISOString() ?? null,
});

export async function loadRestaurant(tx: Tx, id: string): Promise<PlatformRestaurant> {
  return toRestaurant(found(await restaurants(tx).where('r.id', '=', id).executeTakeFirst(), 'This restaurant'));
}
