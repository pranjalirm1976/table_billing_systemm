import { idParams, menuQuery, type Station, stationBody, stationUpdateBody } from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import type { Deps } from '../../http/context.ts';
import { AppError, found, unique } from '../../http/errors.ts';
import { staffRoute } from '../../http/routes.ts';
import { requireBranch } from '../../http/session.ts';
import { kitchenBoardRoutes } from './board.ts';

export { afterCancel, loadTickets, queueJob, sendToKitchen } from './tickets.ts';

const COLUMNS = ['id', 'name', 'late_after_minutes', 'is_default'] as const;
const NAME_TAKEN = ['kitchen_stations_name_key', 'name', 'There is already a station with this name'] as const;

export function kitchenRoutes(app: FastifyInstance, deps: Deps) {
  kitchenBoardRoutes(app, deps);

  staffRoute(app, deps, {
    method: 'GET',
    url: '/kitchen/stations',
    access: 'any_staff',
    query: menuQuery,
    handler: async ({ tx, auth, query }): Promise<{ stations: Station[] }> => {
      requireBranch(auth, query.branch_id);
      return {
        stations: await tx
          .selectFrom('kitchen_stations')
          .where('branch_id', '=', query.branch_id)
          .where('is_active', '=', true)
          .orderBy('is_default', 'desc')
          .orderBy('name')
          .select(COLUMNS)
          .execute(),
      };
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/kitchen/stations',
    access: 'settings.manage',
    body: stationBody,
    handler: async ({ tx, auth, body, audit, emit }) => {
      requireBranch(auth, body.branch_id);
      const station = await unique(
        ...NAME_TAKEN,
        tx
          .insertInto('kitchen_stations')
          .values({ ...body, restaurant_id: auth.restaurantId })
          .returning(COLUMNS)
          .executeTakeFirstOrThrow(),
      );
      await audit({
        action: 'station.added',
        entity_type: 'kitchen_station',
        entity_id: station.id,
        branch_id: body.branch_id,
        after: station,
      });
      emit(body.branch_id, 'stations.changed', station.id);
      return { station };
    },
  });

  staffRoute(app, deps, {
    method: 'PATCH',
    url: '/kitchen/stations/:id',
    access: 'settings.manage',
    params: idParams,
    body: stationUpdateBody,
    handler: async ({ tx, auth, params, body, audit, emit }) => {
      const before = found(
        await tx
          .selectFrom('kitchen_stations')
          .where('id', '=', params.id)
          .where('is_active', '=', true)
          .select([...COLUMNS, 'branch_id'])
          .forUpdate()
          .executeTakeFirst(),
        'This station',
      );
      requireBranch(auth, before.branch_id);
      if (body.is_active === false) {
        if (before.is_default) {
          throw new AppError(409, 'DEFAULT_STATION', 'Make another station the default first.');
        }
        // Its dishes go to the default station.
        await tx
          .updateTable('branch_menu_items')
          .set({ station_id: null })
          .where('station_id', '=', params.id)
          .execute();
      }
      if (body.is_default) {
        await tx
          .updateTable('kitchen_stations')
          .set({ is_default: false })
          .where('branch_id', '=', before.branch_id)
          .where('is_default', '=', true)
          .execute();
      }
      if (Object.keys(body).length) {
        await unique(...NAME_TAKEN, tx.updateTable('kitchen_stations').set(body).where('id', '=', params.id).execute());
      }
      const { branch_id, ...shown } = before;
      await audit({
        action: body.is_active === false ? 'station.removed' : 'station.changed',
        entity_type: 'kitchen_station',
        entity_id: params.id,
        branch_id,
        before: shown,
        after: body.is_active === false ? null : { ...shown, ...body },
      });
      emit(branch_id, 'stations.changed', params.id);
    },
  });
}
