import { z } from 'zod';

const list = z
  .string()
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.url()).min(1));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  PORT: z.coerce.number().int().default(4000),
  WEB_ORIGINS: list,
  /** Address of the guest app. It is printed inside every QR code, so it must never change. */
  GUEST_URL: z.url().transform((url) => url.replace(/\/$/, '')),
  TRUSTED_PROXIES: z.coerce.number().int().min(0).default(0),
  DATABASE_URL: z.string().min(1),
  PLATFORM_DATABASE_URL: z.string().min(1),
  LISTEN_DATABASE_URL: z.string().min(1),
  SUPABASE_URL: z.url(),
  SUPABASE_PUBLISHABLE_KEY: z.string().min(1),
  IMAGE_S3_URL: z.url(),
  IMAGE_S3_REGION: z.string().min(1),
  IMAGE_S3_KEY_ID: z.string().min(1),
  IMAGE_S3_SECRET: z.string().min(1),
  IMAGE_PUBLIC_URL: z.url(),
  PIN_PEPPER: z.string().min(32),
  /** Encrypts restaurants' payment gateway keys. 32 random bytes, base64. Without it no gateway can be connected. */
  PAYMENT_SECRETS_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'Must be 32 bytes, base64')
    .optional(),
});
export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Names only: a bad value may itself be a secret.
    const names = [...new Set(result.error.issues.map((i) => i.path.join('.')))].join(', ');
    throw new Error(`Missing or invalid environment variables: ${names}`);
  }
  return result.data;
}
