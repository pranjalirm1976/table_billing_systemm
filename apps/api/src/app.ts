import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import etag from '@fastify/etag';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyError, type FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { ZodError } from 'zod';
import type { Deps } from './http/context.ts';
import { AppError } from './http/errors.ts';
import { auditRoutes } from './modules/audit/index.ts';
import { eventRoutes } from './modules/events/index.ts';
import { floorRoutes } from './modules/floor/index.ts';
import { guestRoutes } from './modules/guests/index.ts';
import { identityRoutes } from './modules/identity/index.ts';
import { kitchenRoutes } from './modules/kitchen/index.ts';
import { menuRoutes } from './modules/menu/index.ts';
import { orderRoutes } from './modules/orders/index.ts';
import { platformRoutes } from './modules/platform/index.ts';
import { printingRoutes } from './modules/printing/index.ts';
import { taxRoutes } from './modules/tax/index.ts';
import { tenancyRoutes } from './modules/tenancy/index.ts';

type RouteInfo = { method: string; url: string; access: string };

export async function buildApp(deps: Deps, onRoute?: (route: RouteInfo) => void) {
  const { config } = deps;
  const app = Fastify({
    logger:
      config.NODE_ENV === 'test'
        ? { level: 'error' }
        : { redact: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'] },
    // Believe the forwarded address only as far as our own proxies added to it.
    trustProxy: (_address, hop) => hop < config.TRUSTED_PROXIES,
    bodyLimit: 256 * 1024,
    genReqId: () => `req_${crypto.randomUUID().slice(0, 13)}`,
  });

  app.addHook('onRoute', (route) => {
    if (route.method === 'OPTIONS') return;
    const access = route.config?.access;
    if (!access) throw new Error(`${route.method} ${route.url} does not say who may use it`);
    onRoute?.({ method: String(route.method), url: route.url, access });
  });

  await app.register(cookie);
  await app.register(etag); // an unchanged menu is answered with 304 and no body
  // The guest app reaches only the guest endpoints. A fault in it can never act as staff.
  const guestOrigins = [new URL(config.GUEST_URL).origin];
  const originsFor = (url: string) => (url.startsWith('/v1/public/') ? guestOrigins : config.WEB_ORIGINS);
  await app.register(cors, () => (request: FastifyRequest, done: (error: null, options: object) => void) => {
    done(null, {
      origin: originsFor(request.url),
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
    });
  });
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: (_request, limit) =>
      new AppError(429, 'TOO_MANY_REQUESTS', `Too many attempts. Try again in ${limit.after}.`),
  });

  // Cookies are sent automatically, so a foreign page must not be able to trigger changes.
  app.addHook('onRequest', async (request, reply) => {
    const { origin } = request.headers;
    if (origin && !['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !originsFor(request.url).includes(origin)) {
      throw new AppError(403, 'ORIGIN_NOT_ALLOWED', 'This site may not use the API.');
    }
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
  });

  app.setErrorHandler((error: FastifyError | AppError | ZodError, request, reply) => {
    const answer = toAnswer(error);
    if (answer.status >= 500) request.log.error(error);
    return reply.status(answer.status).send({
      error: { code: answer.code, message: answer.message, details: answer.details, request_id: request.id },
    });
  });
  app.setNotFoundHandler((request, reply) =>
    reply.status(404).send({
      error: { code: 'NOT_FOUND', message: 'There is nothing at this address.', request_id: request.id },
    }),
  );

  app.get('/health', { config: { access: 'public' } }, async () => {
    await sql`select 1`.execute(deps.db);
    return { status: 'ok' };
  });

  await app.register(
    async (v1) => {
      identityRoutes(v1, deps);
      tenancyRoutes(v1, deps);
      taxRoutes(v1, deps);
      kitchenRoutes(v1, deps);
      menuRoutes(v1, deps);
      floorRoutes(v1, deps);
      orderRoutes(v1, deps);
      guestRoutes(v1, deps);
      auditRoutes(v1, deps);
      printingRoutes(v1, deps, eventRoutes(v1, deps));
      platformRoutes(v1, deps);
    },
    { prefix: '/v1' },
  );
  return app;
}

type Answer = { status: number; code: string; message: string; details?: unknown };

function toAnswer(error: FastifyError | AppError | ZodError): Answer {
  if (error instanceof AppError) return error;
  if (error instanceof ZodError) {
    const fields = error.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
    return {
      status: 400,
      code: 'INVALID_INPUT',
      message: fields[0]?.message ?? 'Check the form.',
      details: { fields },
    };
  }
  // Keys include the restaurant, so this is an id that is wrong, old or someone else's.
  if (error.code === '23503') {
    return {
      status: 404,
      code: 'NOT_FOUND',
      message: 'Something you chose does not exist any more. Load the page again.',
    };
  }
  if (error.statusCode && error.statusCode < 500) {
    return { status: error.statusCode, code: 'BAD_REQUEST', message: error.message };
  }
  return {
    status: 500,
    code: 'SERVER_ERROR',
    message: 'Something went wrong on our side. It is safe to try again.',
  };
}
