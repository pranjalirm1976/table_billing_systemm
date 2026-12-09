import type { FastifyInstance } from 'fastify';
import type { Deps } from '../../http/context.ts';
import { accountRoutes } from './account-routes.ts';
import { deviceRoutes } from './device-routes.ts';

export { byDevice } from './device-routes.ts';

import { staffRoutes } from './staff-routes.ts';

export { type AuthProvider, type Identity, supabaseAuth } from './auth-provider.ts';

export function identityRoutes(app: FastifyInstance, deps: Deps) {
  accountRoutes(app, deps);
  deviceRoutes(app, deps);
  staffRoutes(app, deps);
}
