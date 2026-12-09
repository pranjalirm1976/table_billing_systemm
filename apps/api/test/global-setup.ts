// Tests run against a real PostgreSQL: the rules being tested live in it.
import pg from 'pg';
import { migrate } from '../../../database/migrate.ts';

export const OWNER_URL = process.env.TEST_OWNER_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
export const ROLE_PASSWORD = 'local-only'; // roles are shared with the development database
/** Another name lets a second run (say, one failing seed) go on beside a long one. */
const TEST_DB = process.env.TEST_DB ?? 'pos_test';
if (!/^pos_test\w*$/.test(TEST_DB)) throw new Error('TEST_DB must start with pos_test');

export function testUrl(role = 'postgres') {
  const url = new URL(OWNER_URL);
  url.pathname = `/${TEST_DB}`;
  if (role !== 'postgres') {
    url.username = role;
    url.password = ROLE_PASSWORD;
  }
  return url.href;
}

export default async function setup() {
  const admin = new pg.Client({ connectionString: OWNER_URL });
  await admin.connect().catch(() => {
    throw new Error('No test database. Run "npm run infra:up" first.');
  });
  await admin.query(`drop database if exists ${TEST_DB} with (force)`);
  await admin.query(`create database ${TEST_DB}`);
  await admin.end();
  await migrate(testUrl(), ROLE_PASSWORD);
}
