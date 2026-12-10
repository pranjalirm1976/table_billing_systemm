import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import type { Me, Role } from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { type Config, loadConfig } from '../src/config.ts';
import { connect } from '../src/db/index.ts';
import { AppError } from '../src/http/errors.ts';
import { fakeGateway } from '../src/modules/billing/index.ts';
import type { AuthProvider } from '../src/modules/identity/index.ts';
import { s3Images } from '../src/modules/menu/index.ts';
import { testUrl } from './global-setup.ts';

export const ORIGIN = 'http://pos.test';
export const GUEST_ORIGIN = 'http://qr.test';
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
    GUEST_URL: GUEST_ORIGIN,
    TRUSTED_PROXIES: 1, // lets each test client have its own address, and rate limit
    DATABASE_URL: testUrl('app_api'),
    PLATFORM_DATABASE_URL: testUrl('app_platform'),
    LISTEN_DATABASE_URL: testUrl('app_api'),
    SUPABASE_URL: 'http://unused.test',
    SUPABASE_PUBLISHABLE_KEY: 'unused',
    PIN_PEPPER: 'test-pepper-test-pepper-test-pepper',
    PAYMENT_SECRETS_KEY: Buffer.alloc(32, 7).toString('base64'),
  };
  const deps = {
    config,
    db: connect(config.DATABASE_URL, 10),
    platformDb: connect(config.PLATFORM_DATABASE_URL, 2),
    auth: fakeAuth(),
    images: s3Images(config),
    gateways: { fake: fakeGateway() },
  };
  const routes: { method: string; url: string; access: string }[] = [];
  const app = await buildApp(deps, (route) => routes.push(route));
  await app.ready();
  return {
    app,
    deps,
    routes,
    client: () => new Client(app),
    phone: () => new Client(app, GUEST_ORIGIN),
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
  origin: string;
  constructor(app: FastifyInstance, origin = ORIGIN) {
    this.app = app;
    this.origin = origin;
  }

  async send(method: string, path: string, body?: object, headers: Record<string, string> = {}) {
    const response = await this.app.inject({
      method: method as 'GET',
      url: `/v1${path}`,
      headers: {
        origin: this.origin,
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
    const json: any = !response.body
      ? undefined
      : String(response.headers['content-type'] ?? '').includes('json')
        ? response.json()
        : String(response.headers['content-type']).includes('zip')
          ? response.rawPayload // an archive, as bytes
          : response.body; // a spreadsheet or another file, as text
    return { status: response.statusCode, body: json, code: json?.error?.code as string | undefined };
  }
  get = (path: string) => this.send('GET', path);
  post = (path: string, body?: object, headers?: Record<string, string>) => this.send('POST', path, body, headers);
  patch = (path: string, body: object) => this.send('PATCH', path, body);
  put = (path: string, body: object) => this.send('PUT', path, body);
  delete = (path: string) => this.send('DELETE', path);
}

export { category, dish } from './shapes.ts';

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

type Message = { event: string; id: number; data: { type?: string }; at: number };

/** Reads a live stream the way a browser does. */
export async function listen(base: string, path: string, cookies: Record<string, string>, headers = {}) {
  const abort = new AbortController();
  const cookie = Object.entries(cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
  const response = await fetch(`${base}/v1${path}`, {
    signal: abort.signal,
    headers: { origin: ORIGIN, cookie, ...headers },
  });
  const messages: Message[] = [];
  const read = async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body ?? []) {
      buffer += decoder.decode(chunk, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        const field = (name: string) => part.match(new RegExp(`^${name}: (.*)$`, 'm'))?.[1] ?? '';
        messages.push({
          event: field('event'),
          id: Number(field('id')),
          data: JSON.parse(field('data')),
          at: Date.now(),
        });
      }
    }
  };
  let ended = false;
  const reading = (response.ok ? read().catch(() => {}) : Promise.resolve()).then(() => {
    ended = true;
  });
  return {
    status: response.status,
    messages,
    /** The server ended the stream. */
    ended: () => ended,
    changes: () => messages.filter((m) => m.event === 'change'),
    stop: async () => {
      abort.abort();
      await reading;
    },
  };
}

/** A cart with the key and total that the guest app sends. */
export const cart = (expected_total_paise: number, items: object[], more: object = {}) => ({
  client_request_id: crypto.randomUUID(),
  expected_total_paise,
  confirm_repeat: false,
  items: items.map((item) => ({ quantity: 1, option_ids: [], instructions: null, ...item })),
  ...more,
});
