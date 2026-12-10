// 200 guests at 40 tables order within a few minutes, on bad connections, in
// each of several restaurants at once: "npm run test:load -- 3" runs three.
// Uses the test database, never the development one.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import type { GuestHome, Inbox } from '@pos/contracts';
import setup from './global-setup.ts';
import { cart, category, dish, GUEST_ORIGIN, newRestaurant, ORIGIN, ok, ownerSql, startApp } from './helpers.ts';

const TABLES = 40;
const GUESTS = 200;
const ORDERS_EACH = 4;
const THINK_MS = 20_000; // a guest is usually slower, so this is busier than a real evening
const LOST_ANSWERS = 0.15;
const PORT = 4100;
const base = `http://127.0.0.1:${PORT}/v1`;
const PLACES = Math.max(1, Number(process.argv[2] ?? 1));

await setup();
const prepare = await startApp();
async function place(n: number) {
  const r = await newRestaurant(prepare.client, `Busy Place ${n}`);
  const till = await r.enrol();
  const labels = Array.from({ length: TABLES }, (_, i) => `${i + 1}`);
  await ok(r.owner.post('/tables', { branch_id: r.branchId, area_id: null, seats: 5, labels }));
  for (let c = 1; c <= 12; c++) {
    const { id } = await ok(r.owner.post('/menu/categories', category(`Category ${c}`)));
    const add = (d: number) =>
      r.owner.post('/menu/items', dish(id, `Dish ${c}.${d}`, { description: 'Slowly cooked, with a fresh salad' }));
    for (let d = 1; d <= 10; d++) await ok(add(d));
  }
  const qrPath = `/branches/${r.branchId}/qr-ordering`;
  await ok(r.owner.put(qrPath, { enabled: true, approval_mode: 'approve_first' }));
  const codes: { url: string }[] = (await ok(r.owner.get(qrPath))).codes;
  return { r, till, codes, sent: new Set<string>() };
}
const places: Awaited<ReturnType<typeof place>>[] = [];
for (let n = 1; n <= PLACES; n++) places.push(await place(n));

const { config } = prepare.deps;
const server = spawn(process.execPath, ['apps/api/src/server.ts'], {
  stdio: ['ignore', 'ignore', 'inherit'],
  env: {
    ...process.env,
    ...Object.fromEntries(Object.entries(config).map(([key, value]) => [key, String(value)])),
    NODE_ENV: 'production',
    PORT: String(PORT),
  },
});
for (let tries = 0; !(await fetch(`http://127.0.0.1:${PORT}/health`).catch(() => null))?.ok; tries++) {
  if (tries > 50) throw new Error('The server did not start');
  await sleep(200);
}

const times: Record<string, number[]> = {};
const refused: Record<string, number> = {};
let nextAddress = 1;

function browser(origin: string, cookies: Record<string, string> = {}) {
  const address = `10.1.${nextAddress >> 8}.${nextAddress++ & 255}`;
  const headers = () => ({
    origin,
    'x-forwarded-for': address,
    cookie: Object.entries(cookies)
      .map(([name, value]) => `${name}=${value}`)
      .join('; '),
  });
  return {
    headers,
    async send<T>(name: string, method: string, path: string, body?: object): Promise<T> {
      const start = performance.now();
      const response = await fetch(base + path, {
        method,
        headers: {
          ...headers(),
          ...(method === 'POST' && { 'idempotency-key': crypto.randomUUID() }),
          ...(body && { 'content-type': 'application/json' }),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await response.text();
      times[name] ??= [];
      times[name].push(performance.now() - start);
      for (const line of response.headers.getSetCookie()) {
        const [, key = '', value = ''] = line.match(/^([^=]+)=([^;]*)/) ?? [];
        cookies[key] = value;
      }
      if (!response.ok) {
        const reason = `${name}: ${response.status} ${JSON.parse(text).error?.code}`;
        refused[reason] = (refused[reason] ?? 0) + 1;
        throw new Error(reason);
      }
      return (text ? JSON.parse(text) : undefined) as T;
    },
  };
}

const streams = new AbortController();
let events = 0;

async function guest(index: number) {
  const { codes, sent } = places[index % PLACES] as (typeof places)[number];
  const phone = browser(GUEST_ORIGIN);
  await sleep(Math.random() * 10_000);
  const token = codes[Math.floor(index / PLACES) % TABLES]?.url.split('/t/')[1];
  const home = await phone.send<GuestHome>('open the menu', 'POST', `/public/qr/${token}/join`);
  const dishes = home.menu.categories.flatMap((c) => c.dishes);
  for (let n = 0; n < ORDERS_EACH; n++) {
    await sleep(THINK_MS * (0.5 + Math.random()));
    const picked = Array.from({ length: 3 }, () => dishes[Math.floor(Math.random() * dishes.length)]);
    const items = [...new Set(picked)].map((d) => ({ variant_id: d?.variants[0]?.id }));
    const order = cart(items.length * 28000, items, { confirm_repeat: true });
    sent.add(order.client_request_id);
    // A lost answer: the phone sends the same order again, sometimes twice at once.
    const copies = Math.random() < LOST_ANSWERS ? 2 : 1;
    await Promise.all(
      Array.from({ length: copies }, () => phone.send('send an order', 'POST', '/public/orders', order)),
    );
    if (Math.random() < LOST_ANSWERS) await phone.send('send an order', 'POST', '/public/orders', order);
    if (n === 0) void follow(phone);
    await phone.send('look at the table', 'GET', '/public/session');
  }
}

async function follow(phone: ReturnType<typeof browser>) {
  try {
    const response = await fetch(`${base}/public/events`, { headers: phone.headers(), signal: streams.signal });
    for await (const chunk of response.body ?? [])
      events += Buffer.from(chunk).toString().split('event: change').length - 1;
  } catch {
    // Ends with the test.
  }
}

let serving = true;
async function waiter({ r, till }: (typeof places)[number]) {
  const screen = browser(ORIGIN, { ...r.owner.cookies });
  const device = browser(ORIGIN, { ...till.client.cookies });
  for (let round = 0; serving; round++) {
    if (round % 10 === 0) await device.send('heartbeat', 'POST', '/device/heartbeat');
    const { waiting } = await screen.send<Inbox>('load the inbox', 'GET', `/branches/${r.branchId}/orders`);
    await screen.send('load the floor', 'GET', `/branches/${r.branchId}/floor`);
    const order_ids = waiting.slice(0, 10).map((o) => o.id);
    if (order_ids.length) await screen.send('accept', 'POST', '/orders/approve', { order_ids });
    await sleep(1500);
  }
}

console.log(`${PLACES} × (${GUESTS} guests, ${TABLES} tables), ${ORDERS_EACH} orders each`);
const started = performance.now();
const waiters = Promise.all(places.flatMap((p) => [waiter(p), waiter(p)]));
const guests = await Promise.allSettled(Array.from({ length: GUESTS * PLACES }, (_, i) => guest(i)));
const seconds = (performance.now() - started) / 1000;
await sleep(3000);
serving = false;
await waiters;

const db = ownerSql();
const results = [];
for (const { r, sent } of places) {
  const { rows } = await db.query(
    `select count(*)::int as orders, count(distinct client_request_id)::int as keys,
       count(distinct order_no)::int as numbers, max(order_no) as last,
       count(distinct table_session_id)::int as visits, count(*) filter (where status <> 'confirmed')::int as open
     from app.orders where branch_id = $1`,
    [r.branchId],
  );
  results.push({ ...rows[0], sent: sent.size });
}
for (const [name, values] of Object.entries(times)) {
  values.sort((a, b) => a - b);
  const at = (share: number) => `${Math.round(values[Math.floor(values.length * share)] ?? 0)} ms`.padStart(8);
  console.log(
    `${name.padEnd(20)} ${String(values.length).padStart(5)} ×  half ${at(0.5)}  95% ${at(0.95)}  99% ${at(0.99)}`,
  );
}
const total = results.reduce((a, b) => a + b.sent, 0);
console.log(`Orders: ${total} in ${seconds.toFixed(0)} s, ${(total / seconds).toFixed(1)} a second`);
console.log('Live messages to guests:', events);
console.log('Refused:', refused);
console.log('In the database:', results);

streams.abort();
server.kill();
await once(server, 'exit');
await db.end();
await prepare.stop();

const failed = guests.filter((g) => g.status === 'rejected').length;
const exact = results.every(
  ({ orders, keys, numbers, last, visits, open, sent }) =>
    [orders, keys, numbers, last].every((n) => n === sent) && visits === TABLES && !open,
);
console.log(exact && !failed ? 'No order was lost or doubled.' : `FAILED: ${failed} guests had an error.`);
process.exit(exact && !failed ? 0 : 1);
