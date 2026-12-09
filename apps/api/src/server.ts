import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { connect } from './db/index.ts';
import { checkGatewayPayments, fakeGateway } from './modules/billing/index.ts';
import { supabaseAuth } from './modules/identity/index.ts';
import { s3Images } from './modules/menu/index.ts';

const config = loadConfig();
const deps = {
  config,
  db: connect(config.DATABASE_URL, 20),
  platformDb: connect(config.PLATFORM_DATABASE_URL, 3),
  auth: supabaseAuth(config.SUPABASE_URL, config.SUPABASE_PUBLISHABLE_KEY),
  images: s3Images(config),
  // The real gateway's adapter waits for its test account. The fake one never runs in production.
  gateways: config.NODE_ENV === 'production' ? {} : { fake: fakeGateway() },
};
const app = await buildApp(deps);
await app.listen({ port: config.PORT, host: '0.0.0.0' });

// Webhooks that never came: ask the gateway. Runs here, next to the gateway adapters; safe
// with several servers because each payment is checked under a row lock.
const checks = setInterval(() => {
  checkGatewayPayments(deps).catch((error) => app.log.error(error));
}, 30_000);

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(checks);
    await app.close(); // finishes running requests and ends event streams
    await Promise.all([deps.db.destroy(), deps.platformDb.destroy()]);
    process.exit(0);
  });
}
