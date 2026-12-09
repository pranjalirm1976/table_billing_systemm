import type { Config } from '../config.ts';
import type { Database } from '../db/index.ts';
import type { Gateways } from '../modules/billing/index.ts';
import type { AuthProvider } from '../modules/identity/index.ts';
import type { ImageStore } from '../modules/menu/index.ts';

/** What the application is made of. Tests pass their own database and login provider. */
export type Deps = {
  config: Config;
  db: Database;
  platformDb: Database;
  auth: AuthProvider;
  images: ImageStore;
  /** Payment gateways by provider name. Outside production this includes the fake one. */
  gateways: Gateways;
};
