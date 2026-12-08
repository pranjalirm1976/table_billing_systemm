import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { AppError } from '../../http/errors.ts';

/** A person whose email address has been proven. */
export type Identity = { id: string; email: string; fullName: string; usedSecondFactor: boolean };

/** Passwords and email codes. Everything after that (sessions, roles) is ours. */
export interface AuthProvider {
  /** Sends a code. Says nothing about whether the address already has an account. */
  startSignup(email: string, password: string, fullName: string): Promise<void>;
  finishSignup(email: string, code: string, password: string): Promise<Identity>;
  signIn(email: string, password: string, totp?: string): Promise<Identity>;
  startReset(email: string): Promise<void>;
  finishReset(email: string, code: string, password: string, totp?: string): Promise<Identity>;
  enrolFactor(email: string, password: string): Promise<{ factor_id: string; qr_code: string; secret: string }>;
  confirmFactor(email: string, password: string, factorId: string, totp: string): Promise<Identity>;
  removeFactors(email: string, password: string, totp: string): Promise<Identity>;
}

export function supabaseAuth(url: string, publishableKey: string): AuthProvider {
  /** A fresh client per call: a shared one would remember the last person who signed in. */
  async function use<T>(work: (client: SupabaseClient) => Promise<T>): Promise<T> {
    const client = createClient(url, publishableKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    try {
      return await work(client);
    } finally {
      // We keep our own session, so the one at Supabase is closed again.
      await client.auth.signOut({ scope: 'local' }).catch(() => {});
    }
  }

  async function passwordLogin(client: SupabaseClient, email: string, password: string) {
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw translate(error);
    return data.user;
  }

  type User = Awaited<ReturnType<typeof passwordLogin>>;
  const verifiedFactors = (user: User) => (user.factors ?? []).filter((f) => f.status === 'verified');
  const identity = (user: User, usedSecondFactor: boolean): Identity => ({
    id: user.id,
    email: user.email ?? '',
    fullName: String(user.user_metadata.full_name || user.email),
    usedSecondFactor,
  });

  /** Asks for the second factor when the account has one. */
  async function secondStep(client: SupabaseClient, user: User, totp?: string): Promise<Identity> {
    const factor = verifiedFactors(user)[0];
    if (!factor) return identity(user, false);
    if (!totp) throw new AppError(401, 'TOTP_REQUIRED', 'Enter the code from your authenticator app.');
    await verifyTotp(client, factor.id, totp);
    return identity(user, true);
  }

  async function verifyTotp(client: SupabaseClient, factorId: string, code: string) {
    const { error } = await client.auth.mfa.challengeAndVerify({ factorId, code });
    if (error) throw translate(error);
  }

  return {
    startSignup: (email, password, fullName) =>
      use(async (client) => {
        const { error } = await client.auth.signUp({ email, password, options: { data: { full_name: fullName } } });
        // Telling strangers which addresses have an account would help them attack it.
        if (error && error.code !== 'user_already_exists') throw translate(error);
      }),

    finishSignup: (email, code, password) =>
      use(async (client) => {
        const { data, error } = await client.auth.verifyOtp({ email, token: code, type: 'signup' });
        if (error) throw translate(error);
        if (!data.user) throw new AppError(401, 'CODE_INVALID', 'This code is wrong or has expired.');
        // Someone else may have started a sign-up with this address earlier and chosen
        // its password. Only the person who can read the email decides.
        const update = await client.auth.updateUser({ password });
        if (update.error && update.error.code !== 'same_password') throw translate(update.error);
        return identity(data.user, false);
      }),

    signIn: (email, password, totp) =>
      use(async (client) => secondStep(client, await passwordLogin(client, email, password), totp)),

    startReset: (email) =>
      use(async (client) => {
        const { error } = await client.auth.resetPasswordForEmail(email);
        if (error) throw translate(error);
      }),

    finishReset: (email, code, password, totp) =>
      use(async (client) => {
        const { data, error } = await client.auth.verifyOtp({ email, token: code, type: 'recovery' });
        if (error) throw translate(error);
        if (!data.user) throw new AppError(401, 'CODE_INVALID', 'This code is wrong or has expired.');
        const person = await secondStep(client, data.user, totp);
        const update = await client.auth.updateUser({ password });
        if (update.error && update.error.code !== 'same_password') throw translate(update.error);
        return person;
      }),

    enrolFactor: (email, password) =>
      use(async (client) => {
        const user = await passwordLogin(client, email, password);
        if (verifiedFactors(user).length) {
          throw new AppError(409, 'TOTP_ALREADY_ON', 'Two-step login is already on for this account.');
        }
        for (const unfinished of user.factors ?? []) await client.auth.mfa.unenroll({ factorId: unfinished.id });
        const { data, error } = await client.auth.mfa.enroll({ factorType: 'totp' });
        if (error) throw translate(error);
        return { factor_id: data.id, qr_code: data.totp.qr_code, secret: data.totp.secret };
      }),

    confirmFactor: (email, password, factorId, totp) =>
      use(async (client) => {
        const user = await passwordLogin(client, email, password);
        await verifyTotp(client, factorId, totp);
        return identity(user, true);
      }),

    removeFactors: (email, password, totp) =>
      use(async (client) => {
        const user = await passwordLogin(client, email, password);
        const person = await secondStep(client, user, totp);
        for (const factor of verifiedFactors(user)) {
          const { error } = await client.auth.mfa.unenroll({ factorId: factor.id });
          if (error) throw translate(error);
        }
        return person;
      }),
  };
}

function translate(error: { code?: string; message: string; status?: number }): Error {
  switch (error.code) {
    case 'invalid_credentials':
    case 'user_banned':
      return new AppError(401, 'WRONG_LOGIN', 'The email address or password is wrong.');
    case 'email_not_confirmed':
      return new AppError(
        403,
        'EMAIL_NOT_CONFIRMED',
        'Confirm your email address first. Sign up again to get a new code.',
      );
    case 'otp_expired':
      return new AppError(401, 'CODE_INVALID', 'This code is wrong or has expired.');
    case 'mfa_verification_failed':
    case 'mfa_challenge_expired':
      return new AppError(
        401,
        'TOTP_INVALID',
        'This authenticator code is wrong. Wait for the next one and try again.',
      );
    case 'mfa_factor_not_found':
      return new AppError(409, 'TOTP_SETUP_EXPIRED', 'Start the setup again.');
    case 'weak_password':
      return new AppError(400, 'WEAK_PASSWORD', 'Choose a stronger password.');
    case 'over_request_rate_limit':
    case 'over_email_send_rate_limit':
      return new AppError(429, 'TOO_MANY_REQUESTS', 'Too many attempts. Wait a minute and try again.');
    default:
      return new Error(`Supabase Auth: ${error.code ?? error.status ?? 'unreachable'}: ${error.message}`);
  }
}
