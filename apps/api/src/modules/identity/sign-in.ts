import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { type Tx, withTenant } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { setCookie } from '../../http/cookies.ts';
import { AppError } from '../../http/errors.ts';
import { newToken, sha256 } from '../../http/secrets.ts';
import { EMAIL_SESSION_DAYS, PIN_SESSION_HOURS } from '../../http/session.ts';
import { writeAudit } from '../audit/index.ts';
import type { Identity } from './auth-provider.ts';

type Membership = { restaurant_id: string; restaurant_name: string; staff_id: string; role_key: string };

/** Records the proven email address, which also accepts invitations sent to it. */
export async function membershipsOf(deps: Deps, person: Identity): Promise<Membership[]> {
  await sql`select app.sync_user(${person.id}::uuid, ${person.email}, ${person.fullName})`.execute(deps.db);
  const { rows } = await sql<Membership>`select * from app.memberships_for_user(${person.id}::uuid)`.execute(deps.db);
  return rows;
}

/** Signs a proven person in to one of their restaurants. */
export async function signInTo(
  deps: Deps,
  request: FastifyRequest,
  reply: FastifyReply,
  memberships: Membership[],
  restaurantId?: string,
) {
  if (!memberships.length) {
    throw new AppError(409, 'NO_RESTAURANT', 'Your account is not part of a restaurant yet.');
  }
  const choices = restaurantId ? memberships.filter((m) => m.restaurant_id === restaurantId) : memberships;
  const [membership, another] = choices;
  if (!membership) throw new AppError(404, 'NOT_FOUND', 'This restaurant was not found.');
  if (another) {
    throw new AppError(409, 'CHOOSE_RESTAURANT', 'Choose a restaurant.', {
      restaurants: memberships.map((m) => ({ id: m.restaurant_id, name: m.restaurant_name })),
    });
  }
  const token = await withTenant(deps.db, membership.restaurant_id, (tx) =>
    openSession(tx, request, membership.restaurant_id, membership.staff_id, null),
  );
  setCookie(reply, deps.config, 'session', token, EMAIL_SESSION_DAYS * 86_400);
}

export async function openSession(
  tx: Tx,
  request: FastifyRequest,
  restaurantId: string,
  staffId: string,
  deviceId: string | null,
): Promise<string> {
  const token = newToken();
  const hours = deviceId ? PIN_SESSION_HOURS : EMAIL_SESSION_DAYS * 24;
  await tx
    .insertInto('staff_sessions')
    .values({
      restaurant_id: restaurantId,
      staff_id: staffId,
      device_id: deviceId,
      token_hash: sha256(token),
      expires_at: sql<Date>`now() + make_interval(hours => ${hours}::int)`,
    })
    .execute();
  await writeAudit(tx, {
    actor_type: 'staff',
    actor_id: staffId,
    device_id: deviceId,
    action: deviceId ? 'session.started_with_pin' : 'session.started_with_email',
    entity_type: 'staff_member',
    entity_id: staffId,
    ip: request.ip,
  });
  return token;
}

export async function revokeSessions(tx: Tx, staffId: string) {
  await tx
    .updateTable('staff_sessions')
    .set({ revoked_at: sql<Date>`now()` })
    .where('staff_id', '=', staffId)
    .where('revoked_at', 'is', null)
    .execute();
}
