import { changesQuery, idParams } from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError } from '../../http/errors.ts';
import { staffRoute } from '../../http/routes.ts';
import { asStaff, requireBranch } from '../../http/session.ts';
import { EventHub } from './hub.ts';
import { currentSeq, readEvents } from './log.ts';

/** Records a change in the branch's numbered log. The caller's commit also publishes it. */
export async function emitEvent(tx: Tx, branchId: string, type: string, entityId: string | null, payload: object = {}) {
  await sql`select app.emit_event(
    ${branchId}::uuid, ${type}::text, ${entityId}::uuid, null, ${JSON.stringify(payload)}::jsonb)`.execute(tx);
}

export function eventRoutes(app: FastifyInstance, deps: Deps) {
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
    // The browser repeats the last id it saw by itself when it reconnects.
    const header = request.headers['last-event-id'];
    const resumeFrom = typeof header === 'string' && /^\d{1,15}$/.test(header) ? Number(header) : null;

    const { restaurantId, lastSeq } = await asStaff(deps, request, async (tx, auth) => {
      requireBranch(auth, branchId);
      return { restaurantId: auth.restaurantId, lastSeq: await currentSeq(tx, branchId) };
    });

    reply.hijack();
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) reply.raw.setHeader(name, value);
    }
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    hub.add({
      branchId,
      restaurantId,
      seq: resumeFrom ?? lastSeq,
      stream: reply.raw,
      // A disabled person or revoked device must lose the stream, not only new requests.
      stillAllowed: () =>
        asStaff(deps, request, async (_tx, auth) => auth.branchIds.has(branchId)).catch((error) => {
          if (error instanceof AppError) return false;
          throw error;
        }),
    });
  });
}
