import type { dishBody, importBody } from '@pos/contracts';
import { sql } from 'kysely';
import type { z } from 'zod';
import type { Tx } from '../../db/index.ts';
import { AppError, found, unique } from '../../http/errors.ts';

type Priced = { id?: string; name: string; price_paise: number };

export const changedMeanwhile = () =>
  new AppError(409, 'CHANGED_MEANWHILE', 'Someone else changed this while you were editing. Close it and look again.');

const CODE_TAKEN = ['menu_items_short_code_key', 'short_code', 'Another dish has this code'] as const;
export const prices = (list: Priced[]) => list.map((v) => `${v.name} ₹${v.price_paise / 100}`).join(', ');
const translations = (hi: string | null) => JSON.stringify(hi ? { hi: { name: hi } } : {});

/**
 * Makes the stored sizes (or options) equal to `wanted`, in that order. Removed ones are
 * only switched off, because old orders point to them.
 */
export async function replacePriced(
  tx: Tx,
  restaurantId: string,
  { table: name, parent }: { table: 'item_variants' | 'modifier_options'; parent: string },
  wanted: Priced[],
) {
  const table = sql.table(`app.${name}`);
  const column = sql.ref(name === 'item_variants' ? 'menu_item_id' : 'group_id');
  const { rows: stored } = await sql<{ id: string }>`
    select id from ${table} where ${column} = ${parent} and is_active`.execute(tx);
  const known = new Set(stored.map((s) => s.id));
  for (const { id } of wanted) if (id && !known.has(id)) throw changedMeanwhile();

  // All off first, so that two sizes can swap names without clashing halfway.
  await sql`update ${table} set is_active = false where ${column} = ${parent} and is_active`.execute(tx);
  for (const [index, { id, name: label, price_paise }] of wanted.entries()) {
    if (id) {
      await sql`update ${table} set name = ${label}, price_paise = ${price_paise}, sort_order = ${index}, is_active = true
                where id = ${id}`.execute(tx);
    } else {
      await sql`insert into ${table} (restaurant_id, ${column}, name, price_paise, sort_order)
                values (${restaurantId}, ${parent}, ${label}, ${price_paise}, ${index})`.execute(tx);
    }
  }
  if (name === 'item_variants') {
    await sql`update app.item_variants set is_default = (sort_order = 0)
              where menu_item_id = ${parent} and is_active`.execute(tx);
  }
}

type DishInput = z.output<typeof dishBody>;

async function requireCategory(tx: Tx, id: string) {
  found(
    await tx
      .selectFrom('menu_categories')
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .select('id')
      .forShare() // not deleted while a dish is being added to it
      .executeTakeFirst(),
    'This category',
  );
}

/** Creates a dish, or replaces one if it still has the version the editor saw. */
export async function saveDish(
  tx: Tx,
  restaurantId: string,
  input: DishInput,
  existing?: { id: string; version: number },
): Promise<string> {
  const { variants, modifier_group_ids, station, name_hi, ...columns } = input;
  await requireCategory(tx, input.category_id);
  const values = { ...columns, translations: translations(name_hi) };

  let id = existing?.id;
  if (existing) {
    const updated = await unique(
      ...CODE_TAKEN,
      tx
        .updateTable('menu_items')
        .set({ ...values, version: existing.version + 1 })
        .where('id', '=', existing.id)
        .where('version', '=', existing.version)
        .where('deleted_at', 'is', null)
        .executeTakeFirst(),
    );
    if (!updated.numUpdatedRows) throw changedMeanwhile();
  } else {
    const row = await unique(
      ...CODE_TAKEN,
      tx
        .insertInto('menu_items')
        .values((eb) => ({
          ...values,
          restaurant_id: restaurantId,
          sort_order: eb
            .selectFrom('menu_items')
            .where('category_id', '=', input.category_id)
            .select(sql<number>`coalesce(max(sort_order), -1) + 1`.as('next')),
        }))
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    id = row.id;
  }
  if (!id) throw new Error('unreachable');

  await replacePriced(tx, restaurantId, { table: 'item_variants', parent: id }, variants);
  await tx.deleteFrom('menu_item_modifier_groups').where('menu_item_id', '=', id).execute();
  const groupIds = [...new Set(modifier_group_ids)];
  if (groupIds.length) {
    const active = await tx
      .selectFrom('modifier_groups')
      .where('id', 'in', groupIds)
      .where('is_active', '=', true)
      .select('id')
      .execute();
    if (active.length !== groupIds.length) found(null, 'One of the choices');
    await tx
      .insertInto('menu_item_modifier_groups')
      .values(
        groupIds.map((group_id, sort_order) => ({
          restaurant_id: restaurantId,
          menu_item_id: id,
          group_id,
          sort_order,
        })),
      )
      .execute();
  }
  if (station) await setStation(tx, restaurantId, station.branch_id, [id], station.station_id);
  return id;
}

export async function setStation(
  tx: Tx,
  restaurantId: string,
  branchId: string,
  dishIds: string[],
  stationId: string | null,
) {
  if (stationId) {
    found(
      await tx
        .selectFrom('kitchen_stations')
        .where('id', '=', stationId)
        .where('branch_id', '=', branchId)
        .where('is_active', '=', true)
        .select('id')
        .forShare()
        .executeTakeFirst(),
      'This station',
    );
  }
  if (!dishIds.length) return;
  await tx
    .insertInto('branch_menu_items')
    .values(
      dishIds.map((menu_item_id) => ({
        restaurant_id: restaurantId,
        branch_id: branchId,
        menu_item_id,
        station_id: stationId,
      })),
    )
    .onConflict((c) => c.columns(['branch_id', 'menu_item_id']).doUpdateSet({ station_id: stationId }))
    .execute();
}

/**
 * Adds an imported menu to the existing one. A dish with the same name in the same
 * category gets the new prices; what the sheet does not say (photo, choices) stays.
 */
export async function importDishes(tx: Tx, restaurantId: string, input: z.output<typeof importBody>['dishes']) {
  // Two imports at once would both create the same category.
  await sql`select pg_advisory_xact_lock(hashtextextended('menu-import:' || ${restaurantId}::text, 0))`.execute(tx);
  const categories = new Map<string, string>();
  const stored = await tx
    .selectFrom('menu_categories')
    .where('deleted_at', 'is', null)
    .select(['id', 'name', 'sort_order'])
    .execute();
  for (const c of stored) categories.set(c.name.toLowerCase(), c.id);
  let nextOrder = Math.max(-1, ...stored.map((c) => c.sort_order)) + 1;

  const existing = await tx
    .selectFrom('menu_items')
    .where('deleted_at', 'is', null)
    .select(['id', 'name', 'category_id', 'version', 'description', 'short_code', 'sort_order', 'translations'])
    .forUpdate()
    .execute();
  const dishKey = (categoryId: string, name: string) => `${categoryId}\n${name.toLowerCase()}`;
  const dishes = new Map(existing.map((d) => [dishKey(d.category_id, d.name), d]));
  const codes = new Map(existing.flatMap((d) => (d.short_code ? [[d.short_code, d.id] as const] : [])));
  let nextDish = Math.max(-1, ...existing.map((d) => d.sort_order)) + 1;

  const result = { added: 0, updated: 0, codes_skipped: [] as string[], new_prices: [] as string[] };
  for (const dish of input) {
    let categoryId = categories.get(dish.category.toLowerCase());
    if (!categoryId) {
      const row = await tx
        .insertInto('menu_categories')
        .values({ restaurant_id: restaurantId, name: dish.category, sort_order: nextOrder++ })
        .returning('id')
        .executeTakeFirstOrThrow();
      categoryId = row.id;
      categories.set(dish.category.toLowerCase(), categoryId);
    }
    const key = dishKey(categoryId, dish.name);
    const old = dishes.get(key);

    let code = dish.short_code ?? old?.short_code ?? null;
    if (code && codes.has(code) && codes.get(code) !== old?.id) {
      result.codes_skipped.push(`${dish.name} (${code})`);
      code = old?.short_code ?? null;
    }
    const shared = { food_type: dish.food_type, short_code: code };

    if (old) {
      const before = await tx
        .selectFrom('item_variants')
        .where('menu_item_id', '=', old.id)
        .where('is_active', '=', true)
        .orderBy('sort_order')
        .select(['id', 'name', 'price_paise'])
        .execute();
      await tx
        .updateTable('menu_items')
        .set({
          ...shared,
          description: dish.description ?? old.description,
          ...(dish.name_hi ? { translations: translations(dish.name_hi) } : {}),
          version: old.version + 1,
        })
        .where('id', '=', old.id)
        .execute();
      const wanted = dish.variants.map((v) => ({
        ...v,
        id: before.find((b) => b.name.toLowerCase() === v.name.toLowerCase())?.id,
      }));
      await replacePriced(tx, restaurantId, { table: 'item_variants', parent: old.id }, wanted);
      const was = prices(before.map((b) => ({ name: b.name, price_paise: Number(b.price_paise) })));
      if (was !== prices(dish.variants)) result.new_prices.push(`${dish.name}: ${was} → ${prices(dish.variants)}`);
      old.version += 1;
      if (old.short_code && old.short_code !== code) codes.delete(old.short_code);
      old.short_code = code;
      if (code) codes.set(code, old.id);
      result.updated++;
      continue;
    }
    const row = await tx
      .insertInto('menu_items')
      .values({
        ...shared,
        restaurant_id: restaurantId,
        category_id: categoryId,
        name: dish.name,
        description: dish.description,
        translations: translations(dish.name_hi),
        sort_order: nextDish++,
      })
      .returning(['id', 'name', 'category_id', 'version', 'description', 'short_code', 'sort_order', 'translations'])
      .executeTakeFirstOrThrow();
    dishes.set(key, row);
    if (code) codes.set(code, row.id);
    await tx
      .insertInto('item_variants')
      .values(
        dish.variants.map((v, i) => ({
          ...v,
          restaurant_id: restaurantId,
          menu_item_id: row.id,
          sort_order: i,
          is_default: i === 0,
        })),
      )
      .execute();
    result.added++;
  }
  return result;
}
