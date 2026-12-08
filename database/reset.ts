// Local only: throws the application schema away and migrates again.
import pg from 'pg';
import { migrate } from './migrate.ts';

const url = process.env.MIGRATION_DATABASE_URL ?? '';
if (!['127.0.0.1', 'localhost'].includes(new URL(url).hostname))
  throw new Error('Refusing: this is not a local database');
const client = new pg.Client({ connectionString: url });
await client.connect();
await client.query('drop schema if exists app cascade; drop schema if exists migrations cascade');
await client.end();
console.log(`Applied ${(await migrate(url, process.env.APP_ROLE_PASSWORD)).join(', ')}`);
