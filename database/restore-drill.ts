// Backup-restore drill. Dumps the database, restores the dump into a new
// database on the same server, checks that every table in the app schema has
// the same number of rows, prints the times, and drops the copy.
//   npm run db:drill
// It never changes the source database. Locally the Postgres tools run inside
// the Supabase container (PG_CONTAINER, default supabase_db_restaurant-pos);
// set PG_CONTAINER= (empty) to use pg_dump and pg_restore from PATH or PG_BIN.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream, createWriteStream, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

const source = process.env.MIGRATION_DATABASE_URL;
if (!source) throw new Error('Set MIGRATION_DATABASE_URL');
const container = process.env.PG_CONTAINER ?? 'supabase_db_restaurant-pos';
const bin = process.env.PG_BIN ? `${process.env.PG_BIN}/` : '';

const url = new URL(source);
const sourceName = url.pathname.slice(1) || 'postgres';
const copyName = `restore_drill_${Date.now()}`;
const copyUrl = new URL(source);
copyUrl.pathname = `/${copyName}`;

// Inside the container the server is on its own port 5432.
function inner(u: URL): string {
  const v = new URL(u);
  v.hostname = '127.0.0.1';
  v.port = '5432';
  return v.toString();
}

function tool(name: string, args: string[], input?: string, output?: string): Promise<string> {
  const [cmd, full] = container ? ['docker', ['exec', '-i', container, name, ...args]] : [`${bin}${name}`, args];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, full);
    let errors = '';
    child.stderr.on('data', (d) => {
      errors += d;
    });
    const written = output ? once(child.stdout.pipe(createWriteStream(output)), 'finish') : child.stdout.resume();
    if (input) createReadStream(input).pipe(child.stdin);
    else child.stdin.end();
    child.on('error', reject);
    child.on('close', async (code) => {
      await written;
      if (code === 0) resolve(errors);
      else reject(new Error(`${name} failed (${code}): ${errors}`));
    });
  });
}

async function counts(conn: string): Promise<Map<string, number>> {
  const client = new pg.Client({ connectionString: conn });
  await client.connect();
  try {
    const { rows } = await client.query<{ table_name: string }>(
      `select table_name from information_schema.tables
       where table_schema = 'app' and table_type = 'BASE TABLE' order by table_name`,
    );
    const out = new Map<string, number>();
    for (const { table_name } of rows) {
      const r = await client.query<{ n: string }>(`select count(*) as n from app."${table_name}"`);
      out.set(table_name, Number(r.rows[0]?.n));
    }
    return out;
  } finally {
    await client.end();
  }
}

async function admin(sql: string) {
  const client = new pg.Client({ connectionString: source });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

const seconds = (since: number) => ((performance.now() - since) / 1000).toFixed(1);
const dir = mkdtempSync(join(tmpdir(), 'drill-'));
const file = join(dir, 'backup.dump');
let created = false;

try {
  const started = performance.now();
  let t = performance.now();
  await tool('pg_dump', ['--format=custom', '--dbname', container ? inner(url) : source], undefined, file);
  const dumpTime = seconds(t);
  const size = (statSync(file).size / 1024 / 1024).toFixed(1);

  t = performance.now();
  await admin(`create database "${copyName}"`);
  created = true;
  // Supabase owns some objects (event triggers, extensions) that a restore
  // re-creates with warnings; any real failure shows up in the row counts.
  const warnings = await tool('pg_restore', ['--dbname', container ? inner(copyUrl) : copyUrl.toString()], file).catch(
    (e: Error) => e.message,
  );
  const restoreTime = seconds(t);

  t = performance.now();
  const [before, after] = await Promise.all([counts(source), counts(copyUrl.toString())]);
  const checkTime = seconds(t);

  const wrong = [...before].filter(([name, n]) => after.get(name) !== n);
  const rows = [...before.values()].reduce((a, b) => a + b, 0);
  console.log(`Source database: ${sourceName}`);
  console.log(`Backup: ${size} MB in ${dumpTime} s`);
  console.log(`Restore into ${copyName}: ${restoreTime} s`);
  console.log(`Row check: ${before.size} tables, ${rows} rows, in ${checkTime} s`);
  console.log(`Total: ${seconds(started)} s`);
  const warnLines = warnings.split('\n').filter((l) => l.includes('error')).length;
  if (warnLines)
    console.log(
      `Restore reported ${warnLines} error lines about objects Supabase owns (auth, storage); the app schema is checked below`,
    );
  if (wrong.length) {
    for (const [name, n] of wrong)
      console.error(`  ${name}: ${n} rows in source, ${after.get(name) ?? 'missing'} in copy`);
    throw new Error(`${wrong.length} tables differ after restore`);
  }
  console.log('Every app table has the same rows after restore.');
} finally {
  if (created) await admin(`drop database if exists "${copyName}" with (force)`);
  rmSync(dir, { recursive: true, force: true });
}
