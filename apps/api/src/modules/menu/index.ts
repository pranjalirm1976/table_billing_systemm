import {
  availabilityBody,
  availabilityParams,
  categoryBody,
  categoryStationBody,
  dishBody,
  dishUpdateBody,
  idParams,
  importBody,
  type Menu,
  menuQuery,
  modifierGroupBody,
  modifierGroupUpdateBody,
  sortOrderBody,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { z } from 'zod';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError, fieldError, found, unique } from '../../http/errors.ts';
import { type StaffContext, staffRoute } from '../../http/routes.ts';
import { asStaff, requireBranch, requirePermission, type StaffAuth } from '../../http/session.ts';
import { requireActivePlan } from '../tenancy/index.ts';
import { isOwnImage, storeDishImage } from './images.ts';
import { loadMenu } from './read.ts';
import { changedMeanwhile, importDishes, prices, replacePriced, saveDish, setStation } from './write.ts';

export { guestMenu } from './guest.ts';
export { type ImageStore, s3Images } from './images.ts';
export { loadMenu } from './read.ts';

const UPLOAD_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const CATEGORY_TAKEN = ['menu_categories_name_key', 'name', 'There is already a category with this name'] as const;

declare module 'fastify' {
  interface FastifyRequest {
    uploadFor?: string;
  }
}

export function menuRoutes(app: FastifyInstance, deps: Deps) {
  /** The menu belongs to the restaurant, so every branch has to hear about a change. */
  const changed = async ({ tx, emit }: Pick<StaffContext, 'tx' | 'emit'>) => {
    const branches = await tx.selectFrom('branches').where('is_active', '=', true).orderBy('id').select('id').execute();
    for (const { id } of branches) emit(id, 'menu.changed', null);
  };

  staffRoute(app, deps, {
    method: 'GET',
    url: '/menu',
    access: 'any_staff',
    query: menuQuery,
    handler: async ({ tx, auth, query, reply }): Promise<Menu> => {
      requireBranch(auth, query.branch_id);
      // The browser may keep it but must ask each time; an unchanged menu costs a 304 and no body.
      reply.header('Cache-Control', 'private, no-cache');
      return loadMenu(tx, query.branch_id, deps.images.url);
    },
  });

  // ── Categories ────────────────────────────────────────────────────────────

  const categoryRow = ({ name_hi, ...rest }: z.output<typeof categoryBody>) => ({
    ...rest,
    translations: JSON.stringify(name_hi ? { hi: { name: name_hi } } : {}),
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/menu/categories',
    access: 'menu.manage',
    body: categoryBody,
    handler: async (ctx) => {
      const { tx, auth, body, audit } = ctx;
      await requireActivePlan(tx);
      const { id } = await unique(
        ...CATEGORY_TAKEN,
        tx
          .insertInto('menu_categories')
          .values((eb) => ({
            ...categoryRow(body),
            restaurant_id: auth.restaurantId,
            sort_order: eb
              .selectFrom('menu_categories')
              .select(sql<number>`coalesce(max(sort_order), -1) + 1`.as('next')),
          }))
          .returning('id')
          .executeTakeFirstOrThrow(),
      );
      await audit({
        action: 'category.added',
        entity_type: 'menu_category',
        entity_id: id,
        after: { name: body.name },
      });
      await changed(ctx);
      return { id };
    },
  });

  staffRoute(app, deps, {
    method: 'PUT',
    url: '/menu/categories/:id',
    access: 'menu.manage',
    params: idParams,
    body: categoryBody,
    handler: async (ctx) => {
      const { tx, params, body, audit } = ctx;
      await requireActivePlan(tx);
      const before = await lockCategory(tx, params.id);
      await unique(
        ...CATEGORY_TAKEN,
        tx.updateTable('menu_categories').set(categoryRow(body)).where('id', '=', params.id).execute(),
      );
      const { name, serve_from, serve_until } = body;
      await audit({
        action: 'category.changed',
        entity_type: 'menu_category',
        entity_id: params.id,
        before,
        after: { name, serve_from, serve_until },
      });
      await changed(ctx);
    },
  });

  staffRoute(app, deps, {
    method: 'DELETE',
    url: '/menu/categories/:id',
    access: 'menu.manage',
    params: idParams,
    handler: async (ctx) => {
      const { tx, params, audit } = ctx;
      await requireActivePlan(tx);
      const { name } = await lockCategory(tx, params.id);
      const dishes = await dishesOf(tx, params.id);
      if (dishes.length) throw new AppError(409, 'CATEGORY_NOT_EMPTY', 'Move or remove its dishes first.');
      await tx
        .updateTable('menu_categories')
        .set({ deleted_at: sql<Date>`now()` })
        .where('id', '=', params.id)
        .execute();
      await audit({ action: 'category.removed', entity_type: 'menu_category', entity_id: params.id, before: { name } });
      await changed(ctx);
    },
  });

  staffRoute(app, deps, {
    method: 'PUT',
    url: '/menu/categories/:id/station',
    access: 'menu.manage',
    params: idParams,
    body: categoryStationBody,
    handler: async (ctx) => {
      const { tx, auth, params, body } = ctx;
      await requireActivePlan(tx);
      requireBranch(auth, body.branch_id);
      await lockCategory(tx, params.id);
      await setStation(tx, auth.restaurantId, body.branch_id, await dishesOf(tx, params.id), body.station_id);
      await changed(ctx);
    },
  });

  // ── Dishes ────────────────────────────────────────────────────────────────

  const checkDish = async (tx: Tx, auth: StaffAuth, body: z.output<typeof dishBody>) => {
    await requireActivePlan(tx);
    if (body.station) requireBranch(auth, body.station.branch_id);
    if (body.image_path && !isOwnImage(auth.restaurantId, body.image_path)) {
      throw fieldError('image_path', 'Upload the picture again');
    }
  };
  const shown = (dish: { name: string; food_type: string; variants: { name: string; price_paise: number }[] }) => ({
    name: dish.name,
    food_type: dish.food_type,
    price: prices(dish.variants),
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/menu/items',
    access: 'menu.manage',
    body: dishBody,
    handler: async (ctx) => {
      const { tx, auth, body, audit } = ctx;
      await checkDish(tx, auth, body);
      const id = await saveDish(tx, auth.restaurantId, body);
      await audit({ action: 'dish.added', entity_type: 'menu_item', entity_id: id, after: shown(body) });
      await changed(ctx);
      return { id };
    },
  });

  staffRoute(app, deps, {
    method: 'PUT',
    url: '/menu/items/:id',
    access: 'menu.manage',
    params: idParams,
    body: dishUpdateBody,
    handler: async (ctx) => {
      const { tx, auth, params, body, audit } = ctx;
      const { version, ...dish } = body;
      await checkDish(tx, auth, dish);
      const before = await lockDish(tx, params.id);
      await saveDish(tx, auth.restaurantId, dish, { id: params.id, version });
      await audit({
        action: 'dish.changed',
        entity_type: 'menu_item',
        entity_id: params.id,
        before: shown(before),
        after: shown(body),
      });
      await changed(ctx);
    },
  });

  staffRoute(app, deps, {
    method: 'DELETE',
    url: '/menu/items/:id',
    access: 'menu.manage',
    params: idParams,
    handler: async (ctx) => {
      const { tx, params, audit } = ctx;
      await requireActivePlan(tx);
      const before = await lockDish(tx, params.id);
      await tx.updateTable('menu_items').set({ deleted_at: sql<Date>`now()` }).where('id', '=', params.id).execute();
      await audit({ action: 'dish.removed', entity_type: 'menu_item', entity_id: params.id, before: shown(before) });
      await changed(ctx);
    },
  });

  staffRoute(app, deps, {
    method: 'PUT',
    url: '/menu/sort-order',
    access: 'menu.manage',
    body: sortOrderBody,
    handler: async (ctx) => {
      const { tx, body } = ctx;
      await requireActivePlan(tx);
      const table = sql.table(body.kind === 'categories' ? 'app.menu_categories' : 'app.menu_items');
      await sql`update ${table} t set sort_order = o.position
                from unnest(${body.ids}::uuid[]) with ordinality as o(id, position)
                where t.id = o.id`.execute(tx);
      await changed(ctx);
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/menu/import',
    access: 'menu.manage',
    body: importBody,
    bodyLimit: 2 * 1024 * 1024,
    handler: async (ctx) => {
      const { tx, auth, body, audit } = ctx;
      await requireActivePlan(tx);
      const { new_prices, ...result } = await importDishes(tx, auth.restaurantId, body.dishes);
      await audit({
        action: 'menu.imported',
        entity_type: 'menu',
        after: { added: result.added, updated: result.updated, new_prices: new_prices.join('; ') },
      });
      await changed(ctx);
      return result;
    },
  });

  // Not a staffRoute: no transaction may stay open while a picture is drawn and uploaded.
  app.addContentTypeParser(UPLOAD_TYPES, { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  app.route({
    method: 'POST',
    url: '/menu/images',
    config: { access: 'menu.manage', rateLimit: { max: 60, timeWindow: 60_000 } },
    bodyLimit: 8 * 1024 * 1024,
    // Before the body is read, so that strangers cannot make the server hold large files.
    preParsing: async (request, _reply, payload) => {
      await asStaff(deps, request, async (tx, auth) => {
        requirePermission(auth, 'menu.manage');
        await requireActivePlan(tx);
        request.uploadFor = auth.restaurantId;
      });
      return payload;
    },
    handler: async (request) => {
      if (!Buffer.isBuffer(request.body) || !request.uploadFor) {
        throw new AppError(400, 'NOT_AN_IMAGE', 'Send a JPEG, PNG or WebP picture.');
      }
      const path = await storeDishImage(deps.images, request.uploadFor, request.body);
      return { image_path: path, image_url: deps.images.url(path) };
    },
  });

  // ── Sold out ──────────────────────────────────────────────────────────────

  // Works with an ended plan too: the kitchen must always be able to say what is gone.
  staffRoute(app, deps, {
    method: 'PUT',
    url: '/branches/:id/menu-items/:itemId/availability',
    access: 'menu.availability',
    params: availabilityParams,
    body: availabilityBody,
    handler: async (ctx) => {
      requireBranch(ctx.auth, ctx.params.id);
      await setAvailability(ctx, ctx.params.id, ctx.params.itemId, ctx.body.state);
    },
  });

  // ── Choices (modifier groups) ─────────────────────────────────────────────

  staffRoute(app, deps, {
    method: 'POST',
    url: '/menu/modifier-groups',
    access: 'menu.manage',
    body: modifierGroupBody,
    handler: async (ctx) => {
      const { tx, auth, body, audit } = ctx;
      await requireActivePlan(tx);
      const { options, ...group } = body;
      const { id } = await tx
        .insertInto('modifier_groups')
        .values({ ...group, restaurant_id: auth.restaurantId })
        .returning('id')
        .executeTakeFirstOrThrow();
      await replacePriced(tx, auth.restaurantId, { table: 'modifier_options', parent: id }, options);
      await audit({
        action: 'choice.added',
        entity_type: 'modifier_group',
        entity_id: id,
        after: { name: group.name, options: prices(options) },
      });
      await changed(ctx);
      return { id };
    },
  });

  staffRoute(app, deps, {
    method: 'PUT',
    url: '/menu/modifier-groups/:id',
    access: 'menu.manage',
    params: idParams,
    body: modifierGroupUpdateBody,
    handler: async (ctx) => {
      const { tx, auth, params, body, audit } = ctx;
      await requireActivePlan(tx);
      const { options, version, ...group } = body;
      const before = await lockGroup(tx, params.id);
      if (before.version !== version) throw changedMeanwhile();
      await tx
        .updateTable('modifier_groups')
        .set({ ...group, version: version + 1 })
        .where('id', '=', params.id)
        .execute();
      await replacePriced(tx, auth.restaurantId, { table: 'modifier_options', parent: params.id }, options);
      await audit({
        action: 'choice.changed',
        entity_type: 'modifier_group',
        entity_id: params.id,
        before: { name: before.name, options: prices(before.options) },
        after: { name: group.name, options: prices(options) },
      });
      await changed(ctx);
    },
  });

  staffRoute(app, deps, {
    method: 'DELETE',
    url: '/menu/modifier-groups/:id',
    access: 'menu.manage',
    params: idParams,
    handler: async (ctx) => {
      const { tx, params, audit } = ctx;
      await requireActivePlan(tx);
      const { name } = await lockGroup(tx, params.id);
      await tx.deleteFrom('menu_item_modifier_groups').where('group_id', '=', params.id).execute();
      await tx.updateTable('modifier_groups').set({ is_active: false }).where('id', '=', params.id).execute();
      await audit({ action: 'choice.removed', entity_type: 'modifier_group', entity_id: params.id, before: { name } });
      await changed(ctx);
    },
  });
}

async function dishesOf(tx: Tx, categoryId: string): Promise<string[]> {
  const rows = await tx
    .selectFrom('menu_items')
    .where('category_id', '=', categoryId)
    .where('deleted_at', 'is', null)
    .select('id')
    .execute();
  return rows.map((r) => r.id);
}

const toNumber = <T extends { price_paise: string }>(row: T) => ({ ...row, price_paise: Number(row.price_paise) });

const lockCategory = async (tx: Tx, id: string) =>
  found(
    await tx
      .selectFrom('menu_categories')
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .select([
        'name',
        sql<string | null>`to_char(serve_from, 'HH24:MI')`.as('serve_from'),
        sql<string | null>`to_char(serve_until, 'HH24:MI')`.as('serve_until'),
      ])
      .forUpdate()
      .executeTakeFirst(),
    'This category',
  );

async function lockDish(tx: Tx, id: string) {
  const dish = found(
    await tx
      .selectFrom('menu_items')
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .select(['name', 'food_type'])
      .forUpdate()
      .executeTakeFirst(),
    'This dish',
  );
  const variants = await tx
    .selectFrom('item_variants')
    .where('menu_item_id', '=', id)
    .where('is_active', '=', true)
    .orderBy('sort_order')
    .select(['name', 'price_paise'])
    .execute();
  return { ...dish, variants: variants.map(toNumber) };
}

async function lockGroup(tx: Tx, id: string) {
  const group = found(
    await tx
      .selectFrom('modifier_groups')
      .where('id', '=', id)
      .where('is_active', '=', true)
      .select(['name', 'version'])
      .forUpdate()
      .executeTakeFirst(),
    'This choice',
  );
  const options = await tx
    .selectFrom('modifier_options')
    .where('group_id', '=', id)
    .where('is_active', '=', true)
    .orderBy('sort_order')
    .select(['name', 'price_paise'])
    .execute();
  return { ...group, options: options.map(toNumber) };
}

/** Sold out for today, for good, or back. "Today" ends when the next business day starts. */
export async function setAvailability(
  { tx, auth, audit, emit }: Pick<StaffContext, 'tx' | 'auth' | 'audit' | 'emit'>,
  branchId: string,
  itemId: string,
  state: 'available' | 'sold_out_today' | 'sold_out',
) {
  const { name } = await lockDish(tx, itemId);
  const nextDay = sql<Date>`(
    select (app.business_date(now(), b.timezone, b.business_day_start) + 1 + b.business_day_start)
           at time zone b.timezone
    from app.branches b where b.id = ${branchId})`;
  const values = {
    is_available: state === 'available',
    unavailable_until: state === 'sold_out_today' ? nextDay : null,
  };
  await tx
    .insertInto('branch_menu_items')
    .values({ ...values, restaurant_id: auth.restaurantId, branch_id: branchId, menu_item_id: itemId })
    .onConflict((c) => c.columns(['branch_id', 'menu_item_id']).doUpdateSet(values))
    .execute();
  await audit({
    action: state === 'available' ? 'dish.available' : 'dish.sold_out',
    entity_type: 'menu_item',
    entity_id: itemId,
    branch_id: branchId,
    after: { name },
  });
  emit(branchId, 'menu.availability_changed', itemId);
}
