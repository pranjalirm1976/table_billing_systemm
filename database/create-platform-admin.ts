// Creates a Super Admin. Run by you, from your own computer:
//   ADMIN_PASSWORD='...' SUPABASE_SECRET_KEY='...' npm run admin:create -- you@example.in "Your Name"
// Two-step login is set up at the first visit.
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';

const [email, fullName] = process.argv.slice(2);
const { ADMIN_PASSWORD, SUPABASE_SECRET_KEY, SUPABASE_URL, MIGRATION_DATABASE_URL } = process.env;
if (!email || !fullName) throw new Error('Usage: npm run admin:create -- <email> "<name>"');
if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) throw new Error('Set ADMIN_PASSWORD, at least 12 characters');
if (!SUPABASE_SECRET_KEY || !SUPABASE_URL || !MIGRATION_DATABASE_URL) {
  throw new Error('Set SUPABASE_SECRET_KEY, SUPABASE_URL and MIGRATION_DATABASE_URL');
}

const { data, error } = await createClient(SUPABASE_URL, SUPABASE_SECRET_KEY).auth.admin.createUser({
  email,
  password: ADMIN_PASSWORD,
  email_confirm: true,
  user_metadata: { full_name: fullName },
});
if (error) throw new Error(`Supabase Auth: ${error.message}`);

const client = new pg.Client({ connectionString: MIGRATION_DATABASE_URL });
await client.connect();
await client.query('begin');
await client.query('select app.sync_user($1, $2, $3)', [data.user.id, email, fullName]);
await client.query(`insert into app.platform_admins (user_id, level) values ($1, 'owner')`, [data.user.id]);
await client.query('commit');
await client.end();
console.log(`${email} can now log in to Super Admin`);
