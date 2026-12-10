// Every endpoint is declared through one of these functions, so access is never forgotten:
// app.ts refuses to start if a route has no `access` setting.
import { approvalBody, type Permission } from '@pos/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest, HTTPMethods } from 'fastify';
import { sql } from 'kysely';
import type { z } from 'zod';
import { type Tx, withResolvedTenant } from '../db/index.ts';
import { type AuditInput, writeAudit } from '../modules/audit/index.ts';
import { emitEvent } from '../modules/events/index.ts';
import { type PlanFeature, requireFeature } from '../modules/tenancy/index.ts';
import type { Deps } from './context.ts';
import { COOKIES } from './cookies.ts';
import { AppError, notSignedIn } from './errors.ts';
import { approvers, pinProblem, tryPin } from './pin.ts';
import { sha256 } from './secrets.ts';
import { asStaff, requirePermission, type StaffAuth } from './session.ts';

declare module 'fastify' {
  interface FastifyContextConfig {
    access?: string;
  }
}

type Schema = z.ZodType | undefined;
type Out<S> = S extends z.ZodType ? z.output<S> : undefined;
type Inputs<B, P, Q> = { body: Out<B>; params: Out<P>; query: Out<Q> };
type Shape<B, P, Q> = {
  method: HTTPMethods;
  url: string;
  body?: B;
  params?: P;
  query?: Q;
  status?: number;
  bodyLimit?: number;
};

function readInputs<B, P, Q>(shape: Shape<B, P, Q>, request: FastifyRequest) {
  const parse = (schema: unknown, value: unknown) => (schema ? (schema as z.ZodType).parse(value) : undefined);
  return {
    params: parse(shape.params, request.params),
    query: parse(shape.query, request.query),
    // No body at all reads as an empty one: a form with only optional fields may send nothing.
    body: parse(shape.body, request.body ?? {}),
  } as Inputs<B, P, Q>;
}

const statusOf = (shape: { status?: number }, value: unknown) => shape.status ?? (value === undefined ? 204 : 200);

// ── Staff ───────────────────────────────────────────────────────────────────

/** `visitId` also tells the phones of the guests at that table. */
type Emit = (branchId: string, type: string, entityId: string | null, visitId?: string | null) => void;

export type StaffContext = {
  tx: Tx;
  auth: StaffAuth;
  request: FastifyRequest;
  reply: FastifyReply;
  audit: (entry: Omit<AuditInput, 'actor_type'>) => Promise<void>;
  /** Sent last, just before commit: it holds the branch's event counter. */
  emit: Emit;
  /** The manager who confirmed this request with a PIN. */
  approverId: string | null;
};

export function staffRoute<B extends Schema = undefined, P extends Schema = undefined, Q extends Schema = undefined>(
  app: FastifyInstance,
  deps: Deps,
  shape: Shape<B, P, Q> & {
    /** A permission, or 'any_staff' when every signed-in person may do it. */
    access: Permission | 'any_staff';
    /** The body may carry an `approval`: the PIN of someone with this permission. */
    approval?: Permission;
    /** A paid feature the restaurant's plan must include. */
    feature?: PlanFeature;
    handler: (ctx: StaffContext & Inputs<B, P, Q>) => Promise<unknown>;
  },
) {
  app.route({
    method: shape.method,
    url: shape.url,
    config: { access: shape.access },
    ...(shape.bodyLimit ? { bodyLimit: shape.bodyLimit } : {}),
    handler: async (request, reply) => {
      const approverId = shape.approval ? await readApproval(deps, request, shape.access, shape.approval) : null;
      const result = await asStaff(deps, request, async (tx, auth) => {
        if (shape.access !== 'any_staff') requirePermission(auth, shape.access);
        if (shape.feature) await requireFeature(tx, shape.feature);
        const inputs = readInputs(shape, request);
        const events: Parameters<Emit>[] = [];

        const run = async () => {
          const value = await shape.handler({
            ...inputs,
            tx,
            auth,
            request,
            reply,
            audit: (entry) =>
              writeAudit(tx, {
                actor_type: 'staff',
                actor_id: auth.staffId,
                device_id: auth.deviceId,
                ip: request.ip,
                ...entry,
              }),
            emit: (...event) => void events.push(event),
            approverId,
          });
          return { status: statusOf(shape, value), value };
        };
        const outcome = shape.method === 'POST' ? await once(tx, auth, request, shape.url, run) : await run();
        for (const event of events) await emitEvent(tx, ...event);
        return outcome;
      });
      return reply.status(result.status).send(result.value);
    },
  });
}

/**
 * A manager's PIN confirms exactly the request it came with, so there is nothing to steal
 * or to use twice. Checked in a transaction of its own: a wrong PIN has to be counted even
 * though the request fails.
 */
async function readApproval(
  deps: Deps,
  request: FastifyRequest,
  access: Permission | 'any_staff',
  permission: Permission,
): Promise<string | null> {
  const given = approvalBody.parse(request.body).approval;
  if (!given) return null;
  const outcome = await asStaff(deps, request, async (tx, auth) => {
    if (access !== 'any_staff') requirePermission(auth, access);
    const [branchId] = auth.branchIds;
    // Guessing PINs must need a device of the restaurant, not only someone's password.
    if (!auth.deviceId || !branchId) return 'wrong';
    const place = { branchId, deviceId: auth.deviceId, ip: request.ip };
    return tryPin(tx, deps, place, approvers(tx, branchId, permission), given);
  });
  if (outcome !== 'correct') throw pinProblem(outcome, 403);
  return given.staff_id;
}

/** The PIN stays out of the stored hash: four digits behind a fast hash are no secret. */
const withoutPin = (body: unknown) =>
  body && typeof body === 'object' && 'approval' in body ? { ...body, approval: undefined } : (body ?? null);

/**
 * Runs a POST once per Idempotency-Key. The key is saved in the same transaction as the
 * change: if the change fails, the key disappears too and a retry starts fresh.
 */
async function once(
  tx: Tx,
  auth: StaffAuth,
  request: FastifyRequest,
  url: string,
  run: () => Promise<{ status: number; value: unknown }>,
) {
  const key = request.headers['idempotency-key'];
  if (typeof key !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(key)) {
    throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header with a UUID.');
  }
  const scope = `${auth.staffId}:${url}`;
  const requestHash = sha256(`${request.url}\n${JSON.stringify(withoutPin(request.body))}`);
  // A second copy of the same request waits here until the first one commits.
  const inserted = await tx
    .insertInto('idempotency_keys')
    .values({ restaurant_id: auth.restaurantId, scope, key, request_hash: requestHash })
    .onConflict((c) => c.doNothing())
    .executeTakeFirst();

  if (!inserted.numInsertedOrUpdatedRows) {
    const first = await tx
      .selectFrom('idempotency_keys')
      .where('scope', '=', scope)
      .where('key', '=', key)
      .select(['request_hash', 'status_code', 'response'])
      .executeTakeFirstOrThrow();
    if (!requestHash.equals(first.request_hash)) {
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for a different request.');
    }
    return { status: first.status_code ?? 200, value: first.response ?? undefined };
  }

  const outcome = await run();
  await tx
    .updateTable('idempotency_keys')
    .set({
      status_code: outcome.status,
      response: outcome.value === undefined ? null : JSON.stringify(outcome.value),
    })
    .where('scope', '=', scope)
    .where('key', '=', key)
    .execute();
  return outcome;
}

// ── Enrolled device, nobody signed in yet ───────────────────────────────────

export type DeviceAuth = { device_id: string; restaurant_id: string; branch_id: string; kind: string };

export async function asDevice<T>(
  deps: Deps,
  request: FastifyRequest,
  work: (tx: Tx, device: DeviceAuth) => Promise<T>,
): Promise<T> {
  const secret = request.cookies[COOKIES.device];
  const notEnrolled = () => new AppError(401, 'DEVICE_NOT_ENROLLED', 'This device is not connected to a restaurant.');
  if (!secret) throw notEnrolled();
  const result = await withResolvedTenant(
    deps.db,
    async (tx) => (await sql<DeviceAuth>`select * from app.resolve_device(${sha256(secret)})`.execute(tx)).rows[0],
    async (tx, device) => ({ value: await work(tx, device) }),
  );
  if (!result) throw notEnrolled();
  return result.value;
}

// ── Guest who scanned a code ────────────────────────────────────────────────

export type GuestAuth = {
  guest_session_id: string;
  restaurant_id: string;
  branch_id: string;
  table_id: string;
  table_session_id: string | null;
};

export async function asGuest<T>(
  deps: Deps,
  request: FastifyRequest,
  work: (tx: Tx, guest: GuestAuth) => Promise<T>,
): Promise<T> {
  const token = request.cookies[COOKIES.guest];
  const ended = () => new AppError(401, 'SCAN_AGAIN', 'Please scan the code on your table again.');
  if (!token) throw ended();
  const result = await withResolvedTenant(
    deps.db,
    async (tx) => (await sql<GuestAuth>`select * from app.resolve_guest(${sha256(token)})`.execute(tx)).rows[0],
    async (tx, guest) => ({ value: await work(tx, guest) }),
  );
  if (!result) throw ended();
  return result.value;
}

export function guestRoute<B extends Schema = undefined, P extends Schema = undefined, Q extends Schema = undefined>(
  app: FastifyInstance,
  deps: Deps,
  shape: Shape<B, P, Q> & {
    /** Requests per minute from one phone. */
    limit: number;
    handler: (ctx: Inputs<B, P, Q> & { tx: Tx; guest: GuestAuth; reply: FastifyReply; emit: Emit }) => Promise<unknown>;
  },
) {
  app.route({
    method: shape.method,
    url: shape.url,
    config: {
      access: 'guest',
      rateLimit: {
        max: shape.limit,
        timeWindow: 60_000,
        keyGenerator: (request: FastifyRequest) => {
          const token = request.cookies[COOKIES.guest];
          return `${shape.url}:${token ? sha256(token).toString('base64') : request.ip}`;
        },
      },
    },
    handler: async (request, reply) => {
      const inputs = readInputs(shape, request);
      const value = await asGuest(deps, request, async (tx, guest) => {
        const events: Parameters<Emit>[] = [];
        const result = await shape.handler({
          ...inputs,
          tx,
          guest,
          reply,
          emit: (...event) => void events.push(event),
        });
        for (const event of events) await emitEvent(tx, ...event);
        return result;
      });
      return reply.status(statusOf(shape, value)).send(value);
    },
  });
}

// ── No login: sign-up, login, device screens ────────────────────────────────

export function publicRoute<B extends Schema = undefined, P extends Schema = undefined, Q extends Schema = undefined>(
  app: FastifyInstance,
  shape: Shape<B, P, Q> & {
    access: 'public' | 'device';
    /** Requests allowed per window (1 minute by default), counted per address or by `by`. */
    limit: { max: number; minutes?: number; by?: (request: FastifyRequest) => string };
    handler: (ctx: Inputs<B, P, Q> & { request: FastifyRequest; reply: FastifyReply }) => Promise<unknown>;
  },
) {
  const { max, minutes = 1, by } = shape.limit;
  app.route({
    method: shape.method,
    url: shape.url,
    config: {
      access: shape.access,
      rateLimit: {
        max,
        timeWindow: minutes * 60_000,
        hook: 'preHandler',
        keyGenerator: (request: FastifyRequest) => `${shape.url}:${by ? by(request) : request.ip}`,
      },
    },
    handler: async (request, reply) => {
      const value = await shape.handler({ ...readInputs(shape, request), request, reply });
      return reply.status(statusOf(shape, value)).send(value);
    },
  });
}

/** Counts attempts per account, so many addresses cannot share the guessing. */
export const byEmail = (request: FastifyRequest) =>
  String((request.body as { email?: unknown } | null)?.email ?? request.ip)
    .trim()
    .toLowerCase()
    .slice(0, 254);

// ── Super Admin ─────────────────────────────────────────────────────────────

export type PlatformAuth = { session_id: string; user_id: string; level: string; full_name: string; email: string };

export function platformRoute<B extends Schema = undefined, P extends Schema = undefined, Q extends Schema = undefined>(
  app: FastifyInstance,
  deps: Deps,
  shape: Shape<B, P, Q> & {
    access: 'platform' | 'platform_owner';
    handler: (
      ctx: Inputs<B, P, Q> & { tx: Tx; auth: PlatformAuth; request: FastifyRequest; reply: FastifyReply },
    ) => Promise<unknown>;
  },
) {
  app.route({
    method: shape.method,
    url: shape.url,
    config: { access: shape.access },
    handler: async (request, reply) => {
      const token = request.cookies[COOKIES.platform];
      if (!token) throw notSignedIn();
      const value = await deps.platformDb.transaction().execute(async (raw) => {
        const tx = raw.withSchema('app') as Tx;
        const auth = await tx
          .selectFrom('platform_sessions as s')
          .innerJoin('platform_admins as a', 'a.user_id', 's.user_id')
          .innerJoin('users as u', 'u.id', 's.user_id')
          .where('s.token_hash', '=', sha256(token))
          .where('s.revoked_at', 'is', null)
          .where('s.expires_at', '>', sql<Date>`now()`)
          .select(['s.id as session_id', 's.user_id', 'a.level', 'u.full_name', 'u.email'])
          .executeTakeFirst();
        if (!auth) throw notSignedIn();
        if (shape.access === 'platform_owner' && auth.level !== 'owner') {
          throw new AppError(403, 'NOT_ALLOWED', 'Only the platform owner can do this.');
        }
        return shape.handler({ ...readInputs(shape, request), tx, auth, request, reply });
      });
      return reply.status(statusOf(shape, value)).send(value);
    },
  });
}
