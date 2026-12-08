// The real login service: codes by email, passwords and authenticator apps.
import { beforeAll, describe, expect, it } from 'vitest';
import { supabaseAuth } from '../src/modules/identity/index.ts';
import { newEmail } from './helpers.ts';
import { codeFor, totp } from './person.ts';

const url = process.env.SUPABASE_URL ?? 'http://127.0.0.1:54321';
// The fixed key of every local Supabase installation, not a secret.
const key = process.env.SUPABASE_PUBLISHABLE_KEY ?? 'sb_publishable_ACJWlzQHlZjBrEguHvfOxg_3BJgxAaH';
const auth = supabaseAuth(url, key);
const PASSWORD = 'correct horse battery';

describe('Supabase Auth', () => {
  const email = newEmail('real');
  const seen = new Set<string>();
  let secret = '';

  beforeAll(async () => {
    const health = await fetch(`${url}/auth/v1/health`, { headers: { apikey: key } }).catch(() => null);
    if (!health?.ok) throw new Error('Supabase Auth is not running. Run "npm run infra:up" first.');
  });

  it('confirms an email address with a code, and the last password wins', async () => {
    await auth.startSignup(email, 'password of a stranger', 'Asha');
    await expect(auth.signIn(email, 'password of a stranger')).rejects.toMatchObject({ code: 'EMAIL_NOT_CONFIRMED' });
    await expect(auth.finishSignup(email, '000000', PASSWORD)).rejects.toMatchObject({ code: 'CODE_INVALID' });
    const person = await auth.finishSignup(email, await codeFor(email, seen), PASSWORD);
    expect(person).toMatchObject({ email, fullName: 'Asha', usedSecondFactor: false });
    await expect(auth.signIn(email, 'password of a stranger')).rejects.toMatchObject({ code: 'WRONG_LOGIN' });
    expect((await auth.signIn(email, PASSWORD)).id).toBe(person.id);
  });

  it('does not reveal that an address is already registered', async () => {
    await expect(auth.startSignup(email, 'another password', 'Eve')).resolves.toBeUndefined();
    expect((await auth.signIn(email, PASSWORD)).fullName).toBe('Asha');
    await expect(auth.startReset(newEmail('nobody'))).resolves.toBeUndefined();
  });

  it('asks for the authenticator app once it is set up', async () => {
    const setup = await auth.enrolFactor(email, PASSWORD);
    secret = setup.secret;
    expect(setup.qr_code).toMatch(/^data:image\/svg/);
    expect((await auth.signIn(email, PASSWORD)).usedSecondFactor).toBe(false); // not confirmed yet
    await expect(auth.confirmFactor(email, PASSWORD, setup.factor_id, '000000')).rejects.toMatchObject({
      code: 'TOTP_INVALID',
    });
    await auth.confirmFactor(email, PASSWORD, setup.factor_id, totp(secret));
    await expect(auth.signIn(email, PASSWORD)).rejects.toMatchObject({ code: 'TOTP_REQUIRED' });
    expect((await auth.signIn(email, PASSWORD, totp(secret))).usedSecondFactor).toBe(true);
    await expect(auth.enrolFactor(email, PASSWORD)).rejects.toMatchObject({ code: 'TOTP_ALREADY_ON' });
  });

  it('resets a password only with the second factor, when there is one', async () => {
    await auth.startReset(email);
    await expect(auth.finishReset(email, await codeFor(email, seen), 'new password 1')).rejects.toMatchObject({
      code: 'TOTP_REQUIRED',
    });
    await new Promise((resolve) => setTimeout(resolve, 1100)); // one email per second
    await auth.startReset(email);
    await auth.finishReset(email, await codeFor(email, seen), 'new password 2', totp(secret));
    await auth.removeFactors(email, 'new password 2', totp(secret));
    expect((await auth.signIn(email, 'new password 2')).usedSecondFactor).toBe(false);
  });
});
