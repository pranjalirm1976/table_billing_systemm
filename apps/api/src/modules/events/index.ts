import { changesQuery, idParams } from '@pos/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError } from '../../http/errors.ts';
import { asGuest, staffRoute } from '../../http/routes.ts';
import { asStaff, requireBranch } from '../../http/session.ts';
import { EventHub } from './hub.ts';

export type { EventHub };

import { currentSeq, readEvents } from './log.ts';

/** Records a change in the branch's numbered log. The caller's commit also publishes it. */
export async function emitEvent(
  tx: Tx,
  branchId: string,
  type: string,
  entityId: string | null,
  visitId: string | null = null,
) {
  await sql`select app.emit_event(
    ${branchId}::uuid, ${type}::text, ${entityId}::uuid, ${visitId}::uuid)`.execute(tx);
}

export function eventRoutes(app: FastifyInstance, deps: Deps): EventHub {
  const hub = new EventHub(deps, app.log);
  app.addHook('onReady', () => hub.start());
  app.addHook('preClose', () => hub.stop());

  // Catch-up for clients that cannot keep a stream open.
  staffRoute(app, deps, {
    method: 'GET',
    url: '/branches/:id/changes',
    access: 'any_staff',
    params: idParams,
    query: changesQuery,
    handler: async ({ tx, auth, params, query }) => {
      requireBranch(auth, params.id);
      return readEvents(tx, params.id, query.after);
    },
  });

  app.get('/branches/:id/events', { config: { access: 'any_staff' } }, async (request, reply) => {
    const { id: branchId } = idParams.parse(request.params);
    const { restaurantId, lastSeq } = await asStaff(deps, request, async (tx, auth) => {
      requireBranch(auth, branchId);
      return { restaurantId: auth.restaurantId, lastSeq: await currentSeq(tx, branchId) };
    });

    hub.add({
      branchId,
      restaurantId,
      visitId: null,
      seq: lastSeen(request) ?? lastSeq,
      stream: openStream(reply),
      // A disabled person or revoked device must lose the stream, not only new requests.
      stillAllowed: () =>
        asStaff(deps, request, async (_tx, auth) => auth.branchIds.has(branchId)).catch((error) => {
          if (error instanceof AppError) return false;
          throw error;
        }),
    });
  });

  // A guest's phone hears only about its own visit.
  app.get('/public/events', { config: { access: 'guest' } }, async (request, reply) => {
    const guest = await asGuest(deps, request, async (tx, g) => ({
      ...g,
      lastSeq: await currentSeq(tx, g.branch_id),
    }));
    const visitId = guest.table_session_id;
    if (!visitId) throw new AppError(409, 'NO_VISIT', 'Nothing has been ordered yet.');
    hub.add({
      branchId: guest.branch_id,
      restaurantId: guest.restaurant_id,
      visitId,
      seq: lastSeen(request) ?? guest.lastSeq,
      stream: openStream(reply),
      stillAllowed: () =>
        asGuest(deps, request, async (_tx, g) => g.table_session_id === visitId).catch((error) => {
          if (error instanceof AppError) return false;
          throw error;
        }),
    });
  });
  return hub;
}

/** The browser repeats the last id it saw by itself when it reconnects. */
function lastSeen(request: FastifyRequest): number | null {
  const header = request.headers['last-event-id'];
  return typeof header === 'string' && /^\d{1,15}$/.test(header) ? Number(header) : null;
}

function openStream(reply: FastifyReply) {
  reply.hijack();
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) reply.raw.setHeader(name, value);
  }
  return reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
  });
}
