import {
  createRestaurantBody,
  loginBody,
  mfaConfirmBody,
  mfaDisableBody,
  mfaEnrolBody,
  resetConfirmBody,
  resetRequestBody,
  signupBody,
  signupVerifyBody,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Deps } from '../../http/context.ts';
import { clearCookie } from '../../http/cookies.ts';
import { AppError } from '../../http/errors.ts';
import { byEmail, publicRoute, staffRoute } from '../../http/routes.ts';
import { createRestaurant } from '../tenancy/index.ts';
import { membershipsOf, signInTo } from './sign-in.ts';

export function accountRoutes(app: FastifyInstance, deps: Deps) {
  publicRoute(app, {
    method: 'POST',
    url: '/auth/signup',
    access: 'public',
    limit: { max: 10, minutes: 60 },
    body: signupBody,
    status: 202,
    handler: async ({ body }) => {
      await deps.auth.startSignup(body.email, body.password, body.full_name);
      return { email: body.email };
    },
  });

  publicRoute(app, {
    method: 'POST',
    url: '/auth/signup/verify',
    access: 'public',
    limit: { max: 10, minutes: 15, by: byEmail },
    body: signupVerifyBody,
    handler: async ({ body, request, reply }) => {
      const person = await deps.auth.finishSignup(body.email, body.code, body.password);
      let memberships = await membershipsOf(deps, person);
      if (!memberships.length && body.restaurant) {
        await createRestaurant(deps.db, person, body.restaurant);
        memberships = await membershipsOf(deps, person);
      }
      await signInTo(deps, request, reply, memberships);
      return {};
    },
  });

  // For someone whose email is confirmed but whose restaurant was never created, for
  // example because the connection dropped in between.
  publicRoute(app, {
    method: 'POST',
    url: '/auth/restaurants',
    access: 'public',
    limit: { max: 10, minutes: 15, by: byEmail },
    body: createRestaurantBody,
    handler: async ({ body, request, reply }) => {
      const person = await deps.auth.signIn(body.email, body.password, body.totp);
      let memberships = await membershipsOf(deps, person);
      if (!memberships.length) {
        await createRestaurant(deps.db, person, body.restaurant);
        memberships = await membershipsOf(deps, person);
      }
      await signInTo(deps, request, reply, memberships);
      return {};
    },
  });

  publicRoute(app, {
    method: 'POST',
    url: '/auth/login',
    access: 'public',
    limit: { max: 10, minutes: 15, by: byEmail },
    body: loginBody,
    handler: async ({ body, request, reply }) => {
      const person = await deps.auth.signIn(body.email, body.password, body.totp);
      await signInTo(deps, request, reply, await membershipsOf(deps, person), body.restaurant_id);
      return {};
    },
  });

  publicRoute(app, {
    method: 'POST',
    url: '/auth/password-reset',
    access: 'public',
    limit: { max: 5, minutes: 60, by: byEmail },
    body: resetRequestBody,
    status: 202,
    handler: async ({ body }) => {
      await deps.auth.startReset(body.email);
      return {};
    },
  });

  publicRoute(app, {
    method: 'POST',
    url: '/auth/password-reset/confirm',
    access: 'public',
    limit: { max: 10, minutes: 15, by: byEmail },
    body: resetConfirmBody,
    handler: async ({ body }) => {
      const person = await deps.auth.finishReset(body.email, body.code, body.password, body.totp);
      // Whoever knew the old password is signed out everywhere.
      await sql`select app.revoke_user_sessions(${person.id}::uuid)`.execute(deps.db);
      return {};
    },
  });

  // The password is asked for again each time: an unlocked laptop must not be enough to
  // change how the account is protected.
  publicRoute(app, {
    method: 'POST',
    url: '/auth/mfa/enrol',
    access: 'public',
    limit: { max: 10, minutes: 15, by: byEmail },
    body: mfaEnrolBody,
    handler: ({ body }) => deps.auth.enrolFactor(body.email, body.password),
  });
  publicRoute(app, {
    method: 'POST',
    url: '/auth/mfa/confirm',
    access: 'public',
    limit: { max: 10, minutes: 15, by: byEmail },
    body: mfaConfirmBody,
    handler: async ({ body }) => {
      await deps.auth.confirmFactor(body.email, body.password, body.factor_id, body.totp);
      return {};
    },
  });
  publicRoute(app, {
    method: 'POST',
    url: '/auth/mfa/disable',
    access: 'public',
    limit: { max: 10, minutes: 15, by: byEmail },
    body: mfaDisableBody,
    handler: async ({ body }) => {
      const person = await deps.auth.removeFactors(body.email, body.password, body.totp);
      if (!person.usedSecondFactor) throw new AppError(409, 'TOTP_NOT_ON', 'Two-step login is not on.');
      return {};
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/auth/logout',
    access: 'any_staff',
    handler: async ({ tx, auth, reply }) => {
      await tx
        .updateTable('staff_sessions')
        .set({ revoked_at: sql<Date>`now()` })
        .where('id', '=', auth.sessionId)
        .execute();
      clearCookie(reply, deps.config, 'session');
    },
  });
}
