import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import pg from 'pg';
import type { DB } from './types.ts';

// A date without a time stays text. As a Date it would move by a day between time zones.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export type Tx = Transaction<DB>;
export type Database = Kysely<DB>;

export function connect(connectionString: string, max = 10): Database {
  const pool = new pg.Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  // Without a listener, a dropped idle connection would stop the whole process.
  pool.on('error', (error) => console.error('Idle database connection failed:', error.message));
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}

/** Two transactions that waited for each other: PostgreSQL stopped this one, so it starts again. */
async function transact<T>(db: Database, work: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction().execute((raw) => work(raw.withSchema('app') as Tx));
    } catch (error) {
      if ((error as { code?: string }).code !== '40P01' || attempt === 3) throw error;
    }
  }
}

/**
 * The only way to touch restaurant data. Everything inside sees one restaurant,
 * because row level security compares each row with this transaction's setting.
 */
export function withTenant<T>(db: Database, restaurantId: string, run: (tx: Tx) => Promise<T>): Promise<T> {
  return transact(db, async (tx) => {
    await setTenant(tx, restaurantId);
    return run(tx);
  });
}

/**
 * For requests that arrive with a secret instead of a known restaurant. `resolve` may
 * only call the SECURITY DEFINER lookups; it returns the restaurant, or null.
 */
export function withResolvedTenant<R extends { restaurant_id: string }, T>(
  db: Database,
  resolve: (tx: Tx) => Promise<R | null | undefined>,
  run: (tx: Tx, resolved: R) => Promise<T>,
): Promise<T | null> {
  return transact(db, async (tx) => {
    const resolved = await resolve(tx);
    if (!resolved) return null;
    await setTenant(tx, resolved.restaurant_id);
    return run(tx, resolved);
  });
}

/** `true` limits the setting to this transaction, so pooled connections stay clean. */
async function setTenant(tx: Tx, restaurantId: string) {
  await sql`select set_config('app.restaurant_id', ${restaurantId}, true)`.execute(tx);
}
