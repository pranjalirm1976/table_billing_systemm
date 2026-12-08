import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import type { Me, Role } from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { type Config, loadConfig } from '../src/config.ts';
import { connect } from '../src/db/index.ts';
import { AppError } from '../src/http/errors.ts';
import type { AuthProvider } from '../src/modules/identity/index.ts';
import { s3Images } from '../src/modules/menu/index.ts';
import { testUrl } from './global-setup.ts';

export const ORIGIN = 'http://pos.test';
export const PASSWORD = 'correct horse battery';
export const CODE = '123456';

/** Stands in for Supabase Auth. The real one is covered by supabase-auth.test.ts. */
export function fakeAuth(): AuthProvider & { factors: Set<string> } {
  const people = new Map<string, { id: string; fullName: string; password: string; confirmed: boolean }>();
  const factors = new Set<string>();
  const check = (email: string, password: string, totp?: string) => {
    const person = people.get(email);
    if (!person?.confirmed || person.password !== password) throw new AppError(401, 'WRONG_LOGIN', 'Wrong');
    if (factors.has(email) && totp !== CODE) throw new AppError(401, 'TOTP_REQUIRED', 'Code');
    return { id: person.id, email, fullName: person.fullName, usedSecondFactor: factors.has(email) };
  };
  const prove = (email: string, code: string, password: string) => {
    const person = people.get(email);
    if (!person || code !== CODE) throw new AppError(401, 'CODE_INVALID', 'Wrong code');
    Object.assign(person, { password, confirmed: true });
    return check(email, password, CODE);
  };
  return {
    factors,
    async startSignup(email, password, fullName) {
      if (!people.get(email)?.confirmed) {
        people.set(email, { id: crypto.randomUUID(), fullName, password, confirmed: false });
      }
    },
    finishSignup: async (email, code, password) => prove(email, code, password),
    signIn: async (email, password, totp) => check(email, password, totp),
    startReset: async () => {},
    finishReset: async (email, code, password) => prove(email, code, password),
    enrolFactor: async () => ({ factor_id: crypto.randomUUID(), qr_code: '', secret: '' }),
    async confirmFactor(email, password) {
      factors.add(email);
      return check(email, password, CODE);
    },
    async removeFactors(email, password, totp) {
      const person = check(email, password, totp);
      factors.delete(email);
      return person;
    },
  };
}

export const ownerSql = () => new pg.Pool({ connectionString: testUrl(), max: 3 });

export async function startApp() {
  // The image storage is the real local one; its values are in .env.example.
  const local = loadConfig(parseEnv(readFileSync('.env.example', 'utf8')) as NodeJS.ProcessEnv);
  const config: Config = {
    ...local,
    NODE_ENV: 'test',
    PORT: 0,
    WEB_ORIGINS: [ORIGIN],
    TRUSTED_PROXIES: 1, // lets each test client have its own address, and rate limit
    DATABASE_URL: testUrl('app_api'),
    PLATFORM_DATABASE_URL: testUrl('app_platform'),
    LISTEN_DATABASE_URL: testUrl('app_api'),
    SUPABASE_URL: 'http://unused.test',
    SUPABASE_PUBLISHABLE_KEY: 'unused',
    PIN_PEPPER: 'test-pepper-test-pepper-test-pepper',
  };
  const deps = {
    config,
    db: connect(config.DATABASE_URL, 10),
    platformDb: connect(config.PLATFORM_DATABASE_URL, 2),
    auth: fakeAuth(),
    images: s3Images(config),
  };
  const routes: { method: string; url: string; access: string }[] = [];
  const app = await buildApp(deps, (route) => routes.push(route));
  await app.ready();
  return {
    app,
    deps,
    routes,
    client: () => new Client(app),
    stop: async () => {
      await app.close();
      await Promise.all([deps.db.destroy(), deps.platformDb.destroy()]);
    },
  };
}

let nextAddress = 1;

/** A browser: keeps cookies and sends the headers our web apps send. */
export class Client {
  cookies: Record<string, string> = {};
  address = `10.0.${nextAddress >> 8}.${nextAddress++ & 255}`;
  app: FastifyInstance;
  constructor(app: FastifyInstance) {
    this.app = app;
  }

  async send(method: string, path: string, body?: object, headers: Record<string, string> = {}) {
    const response = await this.app.inject({
      method: method as 'GET',
      url: `/v1${path}`,
      headers: {
        origin: ORIGIN,
        'x-forwarded-for': this.address,
        ...(method === 'POST' ? { 'idempotency-key': crypto.randomUUID() } : {}),
        ...headers,
      },
      cookies: this.cookies,
      ...(body ? { payload: body } : {}),
    });
    for (const cookie of response.cookies) {
      if (cookie.value) this.cookies[cookie.name] = cookie.value;
      else delete this.cookies[cookie.name];
    }
    // biome-ignore lint/suspicious/noExplicitAny: test code reads many shapes
    const json: any = response.body ? response.json() : undefined;
    return { status: response.statusCode, body: json, code: json?.error?.code as string | undefined };
  }
  get = (path: string) => this.send('GET', path);
  post = (path: string, body?: object, headers?: Record<string, string>) => this.send('POST', path, body, headers);
  patch = (path: string, body: object) => this.send('PATCH', path, body);
  put = (path: string, body: object) => this.send('PUT', path, body);
  delete = (path: string) => this.send('DELETE', path);
}

/** A dish with the least a form sends. */
export const dish = (category_id: string, name: string, more: object = {}) => ({
  category_id,
  name,
  name_hi: null,
  description: null,
  food_type: 'veg',
  short_code: null,
  tax_group_id: null,
  image_path: null,
  variants: [{ name: 'Regular', price_paise: 28000 }],
  modifier_group_ids: [],
  ...more,
});
export const category = (name: string, more: object = {}) => ({
  name,
  name_hi: null,
  tax_group_id: null,
  serve_from: null,
  serve_until: null,
  ...more,
});

export async function ok<T extends { status: number; body: unknown }>(promise: Promise<T>): Promise<T['body']> {
  const response = await promise;
  if (response.status >= 400) throw new Error(`${response.status}: ${JSON.stringify(response.body)}`);
  return response.body;
}

export const newEmail = (name = 'person') => `${name}-${crypto.randomUUID()}@example.in`;

export async function signUp(client: Client, email: string, restaurantName?: string) {
  const person = { email, password: PASSWORD, full_name: email.split('@')[0] };
  await ok(client.post('/auth/signup', person));
  return client.post('/auth/signup/verify', {
    ...person,
    code: CODE,
    restaurant: restaurantName ? { name: restaurantName, state_code: '27' } : undefined,
  });
}

/** A restaurant with its owner signed in. */
export async function newRestaurant(makeClient: () => Client, name = 'Spice Garden') {
  const owner = makeClient();
  const email = newEmail('owner');
  await ok(signUp(owner, email, name));
  const me: Me = await ok(owner.get('/auth/me'));
  const { roles }: { roles: Role[] } = await ok(owner.get('/roles'));
  const role = (key: string) => roles.find((r) => r.key === key)?.id ?? '';
  const branchId = me.branches[0]?.id ?? '';

  const enrol = async (deviceName = 'Counter', kind = 'pos') => {
    const { code } = await ok(owner.post('/devices/enrolment-codes', { name: deviceName, kind, branch_id: branchId }));
    const device = makeClient();
    const { id } = await ok(device.post('/devices/enrol', { code }));
    return { client: device, id: id as string };
  };
  const addWithPin = async (roleKey: string, pin = '4821') => {
    const { staff } = await ok(
      owner.post('/staff', { display_name: `A ${roleKey}`, role_id: role(roleKey), branch_ids: [branchId], pin }),
    );
    return staff.id as string;
  };
  return { owner, email, me, role, branchId, enrol, addWithPin };
}
