import { type DeviceHome, enrolBody, enrolmentCodeBody, idParams, pinLoginBody } from '@pos/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { type Tx, withResolvedTenant } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { COOKIES, DEVICE_COOKIE_SECONDS, setCookie } from '../../http/cookies.ts';
import { AppError, found } from '../../http/errors.ts';
import { pinProblem, staffWithPin, tryPin } from '../../http/pin.ts';
import { asDevice, publicRoute, staffRoute } from '../../http/routes.ts';
import { newEnrolmentCode, newToken, sha256 } from '../../http/secrets.ts';
import { PIN_SESSION_HOURS, requireBranch } from '../../http/session.ts';
import { writeAudit } from '../audit/index.ts';
import { emitEvent } from '../events/index.ts';
import { loadSubscription, requireFeature } from '../tenancy/index.ts';
import { openSession } from './sign-in.ts';

const CODE_MINUTES = 10;

export const byDevice = (request: FastifyRequest) => {
  const secret = request.cookies[COOKIES.device];
  return secret ? sha256(secret).toString('hex') : request.ip;
};

export function deviceRoutes(app: FastifyInstance, deps: Deps) {
  // ── Managing devices ──────────────────────────────────────────────────────
  staffRoute(app, deps, {
    method: 'GET',
    url: '/devices',
    access: 'settings.manage',
    handler: async ({ tx }) => ({
      devices: await tx
        .selectFrom('devices')
        .where('revoked_at', 'is', null)
        .orderBy('created_at')
        .select(['id', 'name', 'kind', 'branch_id', 'last_seen_at', 'created_at'])
        .execute(),
    }),
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/devices/enrolment-codes',
    access: 'settings.manage',
    body: enrolmentCodeBody,
    status: 201,
    handler: async ({ tx, auth, body, audit }) => {
      requireBranch(auth, body.branch_id);
      if (body.kind === 'kds') await requireFeature(tx, 'kitchen_display');
      await requireDeviceSlot(tx);
      const code = newEnrolmentCode();
      const row = await tx
        .insertInto('device_enrolment_codes')
        .values({
          ...body,
          restaurant_id: auth.restaurantId,
          code_hash: sha256(code),
          created_by_staff_id: auth.staffId,
          expires_at: sql<Date>`now() + make_interval(mins => ${CODE_MINUTES}::int)`,
        })
        .returning(['id', 'expires_at'])
        .executeTakeFirstOrThrow();
      await audit({
        action: 'device.code_created',
        entity_type: 'device',
        branch_id: body.branch_id,
        after: { name: body.name, kind: body.kind },
      });
      return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expires_at: row.expires_at };
    },
  });

  staffRoute(app, deps, {
    method: 'DELETE',
    url: '/devices/:id',
    access: 'settings.manage',
    params: idParams,
    handler: async ({ tx, params, audit, emit }) => {
      const device = found(
        await tx
          .updateTable('devices')
          .set({ revoked_at: sql<Date>`now()` })
          .where('id', '=', params.id)
          .where('revoked_at', 'is', null)
          .returning(['id', 'name', 'branch_id'])
          .executeTakeFirst(),
        'This device',
      );
      await audit({
        action: 'device.removed',
        entity_type: 'device',
        entity_id: device.id,
        branch_id: device.branch_id,
        before: { name: device.name },
      });
      emit(device.branch_id, 'device.removed', device.id);
    },
  });

  // ── On the device itself ──────────────────────────────────────────────────
  publicRoute(app, {
    method: 'POST',
    url: '/devices/enrol',
    access: 'public',
    limit: { max: 10, minutes: 10 },
    body: enrolBody,
    handler: async ({ body, request, reply }) => {
      const secret = newToken();
      const device = await withResolvedTenant(
        deps.db,
        async (tx) =>
          (
            await sql<{
              restaurant_id: string;
              branch_id: string;
              kind: 'pos' | 'waiter' | 'kds' | 'print_agent';
              name: string;
            }>`
              select * from app.claim_enrolment_code(${sha256(body.code)})`.execute(tx)
          ).rows[0],
        async (tx, claim) => {
          await requireDeviceSlot(tx);
          const row = await tx
            .insertInto('devices')
            .values({ ...claim, secret_hash: sha256(secret), last_seen_at: sql<Date>`now()` })
            .returning(['id', 'name'])
            .executeTakeFirstOrThrow();
          await writeAudit(tx, {
            actor_type: 'system',
            action: 'device.enrolled',
            entity_type: 'device',
            entity_id: row.id,
            branch_id: claim.branch_id,
            after: { name: row.name, kind: claim.kind },
            ip: request.ip,
          });
          await emitEvent(tx, claim.branch_id, 'device.enrolled', row.id);
          return row;
        },
      );
      if (!device)
        throw new AppError(401, 'CODE_INVALID', 'This code is wrong, already used or older than 10 minutes.');
      setCookie(reply, deps.config, 'device', secret, DEVICE_COOKIE_SECONDS);
      return { id: device.id, name: device.name };
    },
  });

  publicRoute(app, {
    method: 'GET',
    url: '/device',
    access: 'device',
    limit: { max: 60, by: byDevice },
    handler: ({ request }) =>
      asDevice(deps, request, async (tx, device): Promise<DeviceHome> => {
        forStaff(device);
        const row = await tx
          .selectFrom('devices as d')
          .innerJoin('branches as b', 'b.id', 'd.branch_id')
          .innerJoin('restaurants as r', 'r.id', 'd.restaurant_id')
          .where('d.id', '=', device.device_id)
          .select(['d.id', 'd.name', 'd.kind', 'b.name as branch_name', 'r.name as restaurant_name'])
          .executeTakeFirstOrThrow();
        return {
          device: { id: row.id, name: row.name, kind: row.kind },
          restaurant_name: row.restaurant_name,
          branch_name: row.branch_name,
          staff: await staffWithPin(tx, device.branch_id)
            .orderBy('s.display_name')
            .select(['s.id', 's.display_name', 'r.name as role_name'])
            .execute(),
        };
      }),
  });

  publicRoute(app, {
    method: 'POST',
    url: '/device/heartbeat',
    access: 'device',
    limit: { max: 30, by: byDevice },
    handler: ({ request }) =>
      asDevice(deps, request, async (tx, device) => {
        await tx
          .updateTable('devices')
          .set({ last_seen_at: sql<Date>`now()` })
          .where('id', '=', device.device_id)
          .execute();
        // A locked till must still ring, so it learns the number and nothing more.
        const { rows } = await sql<{ waiting: number }>`select (
          (select count(*) from app.orders where branch_id = ${device.branch_id} and status = 'pending_approval')
          + (select count(*) from app.service_requests where branch_id = ${device.branch_id} and resolved_at is null)
        )::int as waiting`.execute(tx);
        return { waiting: device.kind === 'kds' ? 0 : (rows[0]?.waiting ?? 0) };
      }),
  });

  publicRoute(app, {
    method: 'POST',
    url: '/device/pin-login',
    access: 'device',
    limit: { max: 20, by: byDevice },
    body: pinLoginBody,
    handler: async ({ body, request, reply }) => {
      // A wrong PIN is an answer, not an exception: the count of failures must be committed.
      const outcome = await asDevice(deps, request, async (tx, device) => {
        forStaff(device);
        const place = { branchId: device.branch_id, deviceId: device.device_id, ip: request.ip };
        const result = await tryPin(tx, deps, place, staffWithPin(tx, device.branch_id), body);
        if (result !== 'correct') return result;
        return { token: await openSession(tx, request, device.restaurant_id, body.staff_id, device.device_id) };
      });
      if (typeof outcome === 'string') throw pinProblem(outcome);
      setCookie(reply, deps.config, 'session', outcome.token, PIN_SESSION_HOURS * 3_600);
      return {};
    },
  });
}

/** A print agent's key opens the print queue and nothing else: nobody signs in on it. */
function forStaff(device: { kind: string }) {
  if (device.kind === 'print_agent') {
    throw new AppError(403, 'NOT_A_STAFF_DEVICE', 'Staff cannot sign in on a print agent.');
  }
}

/** The lock makes enrolments of one restaurant wait for each other, so two cannot take the last place. */
async function requireDeviceSlot(tx: Tx) {
  await sql`select pg_advisory_xact_lock(hashtextextended('devices:' || app.current_restaurant_id()::text, 0))`.execute(
    tx,
  );
  const { entitlements } = await loadSubscription(tx);
  const { count } = await tx
    .selectFrom('devices')
    .where('revoked_at', 'is', null)
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .executeTakeFirstOrThrow();
  const max = Number(entitlements.max_devices ?? 0);
  if (Number(count) >= max) {
    throw new AppError(403, 'DEVICE_LIMIT', `Your plan includes ${max} devices. Remove one or upgrade.`, { max });
  }
}
