// Applies database/migrations in order, each in its own transaction.
// The same script serves local, test, staging and production.
//   MIGRATION_DATABASE_URL   owner login; never given to the running API
//   APP_ROLE_PASSWORD        optional; sets the password of the three app roles
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

const dir = new URL('./migrations/', import.meta.url);

export async function migrate(connectionString: string, rolePassword?: string): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  const applied: string[] = [];
  try {
    // Two deploys at once must not both migrate.
    await client.query("select pg_advisory_lock(hashtext('restaurant-pos-migrate'))");
    await client.query(`create schema if not exists migrations;
      create table if not exists migrations.applied (
        name text primary key, checksum text not null, applied_at timestamptz not null default now())`);
    const done = new Map<string, string>(
      (await client.query('select name, checksum from migrations.applied')).rows.map((r) => [r.name, r.checksum]),
    );

    for (const name of readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      // Line endings differ between Windows and Linux checkouts; the content does not.
      const sql = readFileSync(new URL(name, dir), 'utf8').replaceAll('\r\n', '\n');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const previous = done.get(name);
      if (previous === checksum) continue;
      if (previous) throw new Error(`${name} was edited after it was applied. Add a new migration instead.`);
      try {
        await client.query('begin');
        await client.query(sql);
        await client.query('insert into migrations.applied (name, checksum) values ($1, $2)', [name, checksum]);
        await client.query('commit');
      } catch (error) {
        await client.query('rollback');
        throw new Error(`Migration ${name} failed: ${(error as Error).message}`, { cause: error });
      }
      applied.push(name);
    }

    if (rolePassword) {
      for (const role of ['app_api', 'app_worker', 'app_platform']) {
        await client.query(`alter role ${role} password ${client.escapeLiteral(rolePassword)}`);
      }
    }
  } finally {
    await client.end();
  }
  return applied;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) throw new Error('MIGRATION_DATABASE_URL is not set');
  const applied = await migrate(url, process.env.APP_ROLE_PASSWORD);
  console.log(applied.length ? `Applied ${applied.join(', ')}` : 'Database is up to date');
}
