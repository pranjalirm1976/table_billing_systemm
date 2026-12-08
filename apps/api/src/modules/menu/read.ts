import type { Menu } from '@pos/contracts';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';

const hindi = sql<string | null>`translations -> 'hi' ->> 'name'`.as('name_hi');

/** The whole menu as one branch sees it. Small enough to send at once: 500 dishes are about 30 KB compressed. */
export async function loadMenu(tx: Tx, branchId: string, imageUrl: (path: string) => string): Promise<Menu> {
  const categories = await tx
    .selectFrom('menu_categories')
    .where('deleted_at', 'is', null)
    .orderBy('sort_order')
    .orderBy('created_at')
    .orderBy('id')
    .select([
      'id',
      'name',
      hindi,
      'tax_group_id',
      sql<string | null>`to_char(serve_from, 'HH24:MI')`.as('serve_from'),
      sql<string | null>`to_char(serve_until, 'HH24:MI')`.as('serve_until'),
    ])
    .execute();
  const dishes = await tx
    .selectFrom('menu_items as i')
    .leftJoin('branch_menu_items as b', (join) =>
      join.onRef('b.menu_item_id', '=', 'i.id').on('b.branch_id', '=', branchId),
    )
    .where('i.deleted_at', 'is', null)
    .orderBy('i.sort_order')
    .orderBy('i.created_at')
    .orderBy('i.id')
    .select([
      'i.id',
      'i.version',
      'i.category_id',
      'i.name',
      hindi,
      'i.description',
      'i.food_type',
      'i.short_code',
      'i.tax_group_id',
      'i.image_path',
      'b.station_id',
      'b.is_available',
      'b.unavailable_until',
    ])
    .execute();
  const variants = await tx
    .selectFrom('item_variants')
    .where('is_active', '=', true)
    .orderBy('sort_order')
    .select(['id', 'menu_item_id', 'name', 'price_paise'])
    .execute();
  const links = await tx
    .selectFrom('menu_item_modifier_groups')
    .orderBy('sort_order')
    .select(['menu_item_id', 'group_id'])
    .execute();
  const groups = await tx
    .selectFrom('modifier_groups')
    .where('is_active', '=', true)
    .orderBy('name')
    .select(['id', 'version', 'name', 'min_select', 'max_select'])
    .execute();
  const options = await tx
    .selectFrom('modifier_options')
    .where('is_active', '=', true)
    .orderBy('sort_order')
    .select(['id', 'group_id', 'name', 'price_paise'])
    .execute();

  const variantsOf = Map.groupBy(variants, (v) => v.menu_item_id);
  const linksOf = Map.groupBy(links, (l) => l.menu_item_id);
  const optionsOf = Map.groupBy(options, (o) => o.group_id);
  const priced = (row: { id: string; name: string; price_paise: string }) => ({
    id: row.id,
    name: row.name,
    price_paise: Number(row.price_paise),
  });
  return {
    categories,
    dishes: dishes.map(({ is_available, unavailable_until, ...dish }) => ({
      ...dish,
      image_url: dish.image_path && imageUrl(dish.image_path),
      variants: (variantsOf.get(dish.id) ?? []).map(priced),
      modifier_group_ids: (linksOf.get(dish.id) ?? []).map((l) => l.group_id),
      sold_out: is_available === false ? { until: unavailable_until?.toISOString() ?? null } : null,
    })),
    modifier_groups: groups.map((group) => ({ ...group, options: (optionsOf.get(group.id) ?? []).map(priced) })),
  };
}
