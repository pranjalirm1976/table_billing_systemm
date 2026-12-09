// Many people act at once at a few tables while connections drop. Afterwards every screen
// must show what the database holds. docs/architecture/07, Phase 4.
// Used by random.test.ts (a few rounds) and random-run.ts (npm run test:random -- 1000).
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Bill, Floor, GuestHome, Inbox, OrderHistory } from '@pos/contracts';
import { QueryClient, QueryObserver } from '@tanstack/query-core';
import { sql } from 'kysely';
import type pg from 'pg';
import { type EventSourceLike, follow } from '../../pos/src/follow.ts';
import { withResolvedTenant } from '../src/db/index.ts';
import { COOKIES } from '../src/http/cookies.ts';
import type { GuestAuth } from '../src/http/routes.ts';
import { sha256 } from '../src/http/secrets.ts';
import { checkGatewayPayments, type FakeGateway } from '../src/modules/billing/index.ts';
import { loadBranch, loadVisit } from '../src/modules/guests/visit.ts';
import { type Client, category, dish, newRestaurant, ok, type startApp } from './helpers.ts';

type Server = Awaited<ReturnType<typeof startApp>>;
type Answer = { status: number; body: unknown; code?: string };

/** The same seed gives the same choices. Timing still differs, which is the point. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(list: readonly T[]): T | undefined => list[int(list.length)];
  return { next, int, pick, chance: (p: number) => next() < p };
}

/** The network between one screen and the server. */
type Line = { down: boolean; refuseNext: boolean };

/**
 * Behaves like a browser's EventSource: reconnects by itself with Last-Event-ID after a
 * network error, and gives up only when the server answers with an error.
 */
class TestSource implements EventSourceLike {
  readyState = 0;
  #listeners = new Map<string, ((event: { data: string }) => void)[]>();
  #abort: AbortController | null = null;
  #lastId: string | null = null;
  #closed = false;
  #url: string;
  #cookies: () => Record<string, string>;
  #origin: string;
  readonly line: Line;

  constructor(url: string, cookies: () => Record<string, string>, origin: string, line: Line) {
    this.#url = url;
    this.#cookies = cookies;
    this.#origin = origin;
    this.line = line;
    setTimeout(() => void this.#connect());
  }

  addEventListener(type: string, listener: (event: { data: string }) => void) {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }

  close() {
    this.#closed = true;
    this.readyState = 2;
    this.#abort?.abort();
  }

  /** The Wi-Fi hiccups. */
  drop() {
    this.#abort?.abort();
  }

  #emit(type: string, data = '') {
    for (const listener of this.#listeners.get(type) ?? []) listener({ data });
  }

  async #connect() {
    if (this.#closed) return;
    const abort = new AbortController();
    this.#abort = abort;
    try {
      if (this.line.down) throw new Error('No network');
      const cookie = Object.entries(this.#cookies())
        .map(([name, value]) => `${name}=${value}`)
        .join('; ');
      const response = await fetch(this.#url, {
        signal: abort.signal,
        headers: { origin: this.#origin, cookie, ...(this.#lastId ? { 'last-event-id': this.#lastId } : {}) },
      });
      if (!response.ok || this.line.refuseNext) {
        // A proxy answered 502, or the server refused: a browser stops here for good.
        this.line.refuseNext = false;
        if (process.env.DEBUG) console.log('refused', this.#url, response.status, await response.text());
        await response.body?.cancel().catch(() => {});
        if (this.#closed) return;
        this.readyState = 2;
        this.#emit('error');
        return;
      }
      this.readyState = 1;
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body ?? []) {
        buffer += decoder.decode(chunk, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop() ?? '';
        for (const part of parts) {
          const field = (name: string) => part.match(new RegExp(`^${name}: (.*)$`, 'm'))?.[1];
          const id = field('id');
          if (id !== undefined) this.#lastId = id;
          const data = field('data');
          if (process.env.DEBUG && this.#url.includes('public')) console.log('guest got', JSON.stringify(part));
          if (data !== undefined && !this.#closed) this.#emit(field('event') ?? 'message', data);
        }
      }
    } catch {
      // A network error: reconnect below.
    }
    if (this.#closed) return;
    this.readyState = 0;
    this.#emit('error');
    setTimeout(() => void this.#connect(), this.line.down ? 100 : 50 + Math.random() * 300);
  }
}

/** One screen: a query client with the data the screen shows, following a stream. */
function screen(
  client: Client,
  streamUrl: string,
  queries: Record<string, () => Promise<unknown>>,
  sources: TestSource[],
  /** A guest's phone loads its visit again on every change: it hears only its own. */
  affected?: Record<string, string[]>,
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 50, staleTime: 0 } } });
  const observers = Object.entries(queries).map(([key, load]) => {
    const observer = new QueryObserver(queryClient, { queryKey: [key], queryFn: load });
    return { key, observer, stop: observer.subscribe(() => {}) };
  });
  const line: Line = { down: false, refuseNext: false };
  const open = () => {
    const source = new TestSource(streamUrl, () => client.cookies, client.origin, line);
    sources.push(source);
    return source;
  };
  let live = false;
  const stop = follow(queryClient, open, (value) => (live = value), {
    silenceMs: 60_000,
    retryMs: () => 100,
    affected,
  });
  return {
    client,
    line,
    queryClient,
    observers,
    live: () => live,
    stop: () => {
      stop();
      for (const o of observers) o.stop();
      queryClient.clear();
    },
  };
}

export type RunResult = { actions: Record<string, number>; orders: number };

/**
 * One evening in fast motion at a restaurant of its own. Throws with an explanation when a
 * screen disagrees with the database or the data breaks a rule.
 */
export async function randomRun(server: Server, db: pg.Pool, seed: number, steps = 60): Promise<RunResult> {
  const rng = random(seed);
  const port = (server.app.server.address() as AddressInfo | null)?.port;
  if (!port) throw new Error('Call app.listen first');
  const base = `http://127.0.0.1:${port}/v1`;

  // ── The restaurant ──
  const r = await newRestaurant(server.client, `Random ${seed}`);
  const labels = ['1', '2', '3', '4', '5'];
  await ok(r.owner.post('/tables', { branch_id: r.branchId, area_id: null, seats: 4, labels }));
  const mains = (await ok(r.owner.post('/menu/categories', category('Mains')))).id;
  for (const [name, price] of [
    ['Dal', 15000],
    ['Paneer', 28000],
    ['Roti', 3000],
  ] as const) {
    await ok(r.owner.post('/menu/items', dish(mains, name, { variants: [{ name: 'Regular', price_paise: price }] })));
  }
  const qrPath = `/branches/${r.branchId}/qr-ordering`;
  await ok(r.owner.put(qrPath, { enabled: true, approval_mode: rng.pick(['approve_first', 'approve_all', 'auto']) }));
  const codes: { label: string; url: string }[] = (await ok(r.owner.get(qrPath))).codes;
  const managerPin = '5937';
  const managerId = await r.addWithPin('manager', managerPin);
  const waiters: Client[] = [];
  for (const [i, pin] of ['4821', '7395'].entries()) {
    const device = await r.enrol(`Waiter ${i + 1}`, 'waiter');
    const staffId = await r.addWithPin('waiter', pin);
    await ok(device.client.post('/device/pin-login', { staff_id: staffId, pin }));
    waiters.push(device.client);
  }
  // Guests can pay by UPI through the test gateway, which also pays late, twice or wrongly.
  const fake = server.deps.gateways.fake as FakeGateway;
  await ok(
    r.owner.post('/payment-accounts', {
      provider: 'fake',
      key_id: `key_random_${seed}_${crypto.randomUUID().slice(0, 8)}`,
      key_secret: 'secret-of-the-key',
      webhook_secret: 'secret-of-the-webhook',
    }),
  );
  const approval = { staff_id: managerId, pin: managerPin };
  // Dishes go back at the till, with the manager's PIN, as they would in the restaurant.
  const till = (await r.enrol('Counter', 'pos')).client;
  const cashierId = await r.addWithPin('cashier', '2580');
  await ok(till.post('/device/pin-login', { staff_id: cashierId, pin: '2580' }));
  /** The gateway tells the server; a webhook may come twice, or never. */
  const deliver = async (hook: { body: Buffer; headers: Record<string, string>; path: string }) => {
    const answer = await server.app.inject({
      method: 'POST',
      url: hook.path,
      headers: hook.headers,
      payload: hook.body,
    });
    check('webhook', { status: answer.statusCode, body: answer.body });
  };
  const qrsHere = async () =>
    (
      await db.query<{ id: string; provider_order_id: string }>(
        `select id, provider_order_id from app.payments where branch_id = $1 and provider_order_id is not null`,
        [r.branchId],
      )
    ).rows;
  const billsHere = async () =>
    (
      await db.query<{ id: string }>(`select id from app.bills where branch_id = $1 and status = 'issued'`, [
        r.branchId,
      ])
    ).rows;

  // ── Screens ──
  const sources: TestSource[] = [];
  const staffQueries = (client: Client) => ({
    floor: () => ok(client.get(`/branches/${r.branchId}/floor`)),
    orders: () => ok(client.get(`/branches/${r.branchId}/orders`)),
    history: () => ok(client.get(`/branches/${r.branchId}/orders/history`)),
  });
  const staffScreens = [r.owner, ...waiters].map((client) =>
    screen(client, `${base}/branches/${r.branchId}/events`, staffQueries(client), sources),
  );
  type Guest = { phone: Client; label: string; screen: ReturnType<typeof screen> | null };
  const guests: Guest[] = [];
  const prices = new Map<string, number>();

  const seen = (s: (typeof staffScreens)[number]) => ({
    floor: s.queryClient.getQueryData<Floor>(['floor']),
    inbox: s.queryClient.getQueryData<Inbox>(['orders']),
    history: s.queryClient.getQueryData<OrderHistory>(['history']),
  });

  /**
   * What GET /public/session answers, without its limit of 60 a minute per phone: this
   * evening runs many times faster than a real one.
   */
  const guestVisit = async (phone: Client) => {
    const token = phone.cookies[COOKIES.guest] ?? '';
    const visit = await withResolvedTenant(
      server.deps.db,
      async (tx) => (await sql<GuestAuth>`select * from app.resolve_guest(${sha256(token)})`.execute(tx)).rows[0],
      async (tx, guest) => loadVisit(tx, guest, await loadBranch(tx, guest.branch_id)),
    );
    return withoutClock(JSON.parse(JSON.stringify(visit)));
  };

  // ── Bookkeeping ──
  const counts: Record<string, number> = {};
  const created = new Set<string>();
  const check = (name: string, answer: Answer) => {
    counts[name] = (counts[name] ?? 0) + 1;
    // 409, 403, 404 and 429 are answers to stale screens or busy phones; these are mistakes.
    if (answer.status >= 500 || answer.status === 400 || answer.status === 422) {
      throw new Error(`Seed ${seed}: ${name} failed with ${answer.status} ${JSON.stringify(answer.body)}`);
    }
    if (answer.status < 300) counts[`${name} ok`] = (counts[`${name} ok`] ?? 0) + 1;
    else if (process.env.CODES) counts[`${name} ${answer.code}`] = (counts[`${name} ${answer.code}`] ?? 0) + 1;
    return answer.status < 300;
  };

  // ── What people do ──
  const staff = () => staffScreens[rng.int(staffScreens.length)] as (typeof staffScreens)[number];
  const tableIn = (floor: Floor | undefined, want: (t: Floor['tables'][number]) => boolean) =>
    rng.pick(floor?.tables.filter(want) ?? []);

  /** Shows a gateway QR for what is due; the guest pays it, mostly correctly. */
  const gatewayPay = async (billId: string, due: number) => {
    const shown = await r.owner.post(`/bills/${billId}/payment-qr`, { amount_paise: due });
    if (!check('paymentQr', shown)) return;
    const row = await db.query<{ provider_order_id: string }>(
      'select provider_order_id from app.payments where id = $1',
      [shown.body.payment_id],
    );
    const qrId = row.rows[0]?.provider_order_id ?? '';
    if (rng.chance(0.15) || fake.qrs.get(qrId)?.closed !== false) return; // walks away; the QR stays
    const hook = fake.pay(qrId, rng.chance(0.1) ? due + 100 : undefined);
    const how = rng.int(4);
    if (how === 0) {
      // The webhook never comes; the cashier taps "Check now".
      check('checkPayment', await r.owner.post(`/payments/${shown.body.payment_id}/check`));
    } else {
      await deliver(hook);
      if (how === 1) await deliver(hook); // sent twice
    }
  };

  const actions: Record<string, () => Promise<void>> = {
    seat: async () => {
      const s = staff();
      const table = tableIn(seen(s).floor, (t) => !t.session);
      if (table) check('seat', await s.client.post(`/tables/${table.id}/sessions`, { guest_count: 1 + rng.int(6) }));
    },
    guestOrder: async () => {
      let guest = rng.chance(0.4) ? undefined : rng.pick(guests);
      if (!guest) {
        const label = rng.pick(labels) ?? '1';
        const phone = server.phone();
        const token = codes.find((c) => c.label === label)?.url.split('/t/')[1];
        const joined = await phone.post(`/public/qr/${token}/join`);
        if (!check('scan', joined)) return;
        for (const d of (joined.body as GuestHome).menu.categories.flatMap((c) => c.dishes)) {
          prices.set(d.variants[0]?.id ?? '', d.variants[0]?.price_paise ?? 0);
        }
        guest = { phone, label, screen: null };
        guests.push(guest);
      }
      const items = [...prices.keys()].filter(() => rng.chance(0.5)).slice(0, 2);
      if (!items.length) items.push([...prices.keys()][0] ?? '');
      const lines = items.map((variant_id) => ({ variant_id, quantity: 1 + rng.int(3) }));
      const total = lines.reduce((sum, l) => sum + l.quantity * (prices.get(l.variant_id) ?? 0), 0);
      const answer = await guest.phone.post('/public/orders', {
        client_request_id: crypto.randomUUID(),
        expected_total_paise: total,
        confirm_repeat: true,
        items: lines.map((l) => ({ ...l, option_ids: [], instructions: null })),
      });
      if (!check('guestOrder', answer)) return;
      created.add((answer.body as { order_id: string }).order_id);
      // The guest app follows its visit once it has ordered.
      guest.screen ??= screen(
        guest.phone,
        `${base}/public/events`,
        { visit: () => guestVisit(guest.phone) },
        sources,
        {},
      );
    },
    waiterOrder: async () => {
      const s = rng.pick(staffScreens.slice(1)) ?? staffScreens[1];
      if (!s) return;
      const table = tableIn(seen(s).floor, () => true);
      if (!table) return;
      const body = {
        client_request_id: crypto.randomUUID(),
        table_id: table.id,
        session_id: table.session?.id ?? null,
        guest_count: table.session ? null : 2,
        items: [
          {
            variant_id: rng.pick([...prices.keys()]) ?? '',
            quantity: 1 + rng.int(4),
            option_ids: [],
            instructions: null,
          },
        ],
        // Most go at once; some waited in a phone's queue.
        taken_seconds_ago: rng.chance(0.8) ? 0 : rng.pick([30, 400, 900]),
        taken_by: null,
      };
      if (!body.items[0]?.variant_id) return;
      const sends = rng.chance(0.2) ? 2 : 1; // the answer was lost, so the queue sends it again
      const answers = await Promise.all(Array.from({ length: sends }, () => s.client.post('/orders', body)));
      for (const answer of answers) {
        if (check('waiterOrder', answer)) created.add((answer.body as { order_id: string }).order_id);
      }
    },
    accept: async () => {
      const s = staff();
      const waiting = seen(s).inbox?.waiting ?? [];
      const some = waiting.filter(() => rng.chance(0.7)).map((o) => o.id);
      if (some.length) check('accept', await s.client.post('/orders/approve', { order_ids: some }));
    },
    reject: async () => {
      const s = staff();
      const order = rng.pick(seen(s).inbox?.waiting ?? []);
      if (order) check('reject', await s.client.post(`/orders/${order.id}/reject`, { reason: 'Kitchen closed' }));
    },
    cancel: async () => {
      const s = staff();
      const confirmed = (seen(s).history?.orders ?? []).filter((o) => o.status === 'confirmed');
      const order = rng.pick(confirmed);
      const item = rng.pick(order?.items.filter((i) => i.quantity > 0) ?? []);
      if (!order || !item) return;
      const body = { quantity: 1, reason: 'Guest changed mind' };
      const path = rng.chance(0.2) ? `/orders/${order.id}/cancel` : `/order-items/${item.id}/cancel`;
      const first = await s.client.post(path, body);
      if (first.code === 'APPROVAL_REQUIRED') {
        check('cancel', await s.client.post(path, { ...body, approval: { staff_id: managerId, pin: managerPin } }));
      } else check('cancel', first);
    },
    transfer: async () => {
      const s = staff();
      const floor = seen(s).floor;
      const from = tableIn(floor, (t) => Boolean(t.session));
      const to = tableIn(floor, (t) => !t.session);
      if (from?.session && to) {
        const body = { from_table_id: from.id, to_table_id: to.id };
        check('transfer', await s.client.post(`/sessions/${from.session.id}/transfer`, body));
      }
    },
    merge: async () => {
      const s = staff();
      const floor = seen(s).floor;
      const into = tableIn(floor, (t) => Boolean(t.session));
      const other = tableIn(floor, (t) => t.session?.id !== into?.session?.id);
      if (into?.session && other) {
        const body = { table_id: other.id, session_id: other.session?.id ?? null };
        check('merge', await s.client.post(`/sessions/${into.session.id}/merge`, body));
      }
    },
    release: async () => {
      const s = staff();
      const tables = seen(s).floor?.tables ?? [];
      const shared = rng.pick(
        tables.filter((t) => t.session && tables.some((u) => u !== t && u.session?.id === t.session?.id)),
      );
      if (shared?.session) {
        check('release', await s.client.post(`/sessions/${shared.session.id}/release`, { table_id: shared.id }));
      }
    },
    close: async () => {
      const s = staff();
      const table = tableIn(seen(s).floor, (t) => Boolean(t.session));
      if (!table?.session) return;
      const id = table.session.id;
      const plain = await s.client.post(`/sessions/${id}/close`);
      if (check('close', plain) || plain.code !== 'NOT_PAID') return;
      // Not paid yet: the cashier bills what is open and takes UPI for what is due, which
      // frees the table. Another person may be doing the same at this moment.
      const preview = await r.owner.post(`/sessions/${id}/bill-preview`, {});
      if (check('billPreview', preview)) {
        check('bill', await r.owner.post(`/sessions/${id}/bills`, { expected_total_paise: preview.body.total_paise }));
      }
      const bills = await r.owner.get(`/sessions/${id}/bills`);
      for (const bill of bills.body?.bills ?? []) {
        if (bill.status !== 'issued' || bill.due_paise <= 0) continue;
        if (rng.chance(0.5)) {
          const body = { id: crypto.randomUUID(), method: 'upi', amount_paise: bill.due_paise, reference: 'random' };
          check('pay', await r.owner.post(`/bills/${bill.id}/payments`, body));
        } else {
          await gatewayPay(bill.id, bill.due_paise);
        }
      }
    },
    /** A guest pays a gateway QR that is still open: late, a second time, or the wrong amount. */
    latePay: async () => {
      const open = (await qrsHere()).filter((q) => fake.qrs.get(q.provider_order_id)?.closed === false);
      const qr = rng.pick(open);
      const shown = qr && fake.qrs.get(qr.provider_order_id);
      if (!qr || !shown || shown.closed) return;
      const hook = fake.pay(qr.provider_order_id, rng.chance(0.3) ? shown.amount_paise - 100 : undefined);
      counts.latePay = (counts.latePay ?? 0) + 1;
      if (rng.chance(0.7)) await deliver(hook);
      else check('checkPayment', await r.owner.post(`/payments/${qr.id}/check`));
    },
    /** A dish goes back on a paid bill, with a manager, sometimes handing the money back. */
    giveBack: async () => {
      const row = rng.pick(await billsHere());
      if (!row) return;
      const read = await r.owner.get(`/bills/${row.id}`);
      if (!check('readBill', read)) return;
      const bill = read.body.bill as Bill;
      const item = rng.pick(bill.items.filter((i) => i.quantity > i.credited_quantity));
      if (!item) return;
      const back = rng.pick(
        bill.payments.filter((p) => p.status === 'succeeded' && p.method === 'upi' && p.verification !== 'gateway'),
      );
      const body = {
        reason: 'Random',
        items: [{ bill_item_id: item.id, quantity: 1 + rng.int(item.quantity - item.credited_quantity) }],
        refund_payment_id: back && rng.chance(0.5) ? back.id : null,
        print: false,
        approval,
      };
      check('giveBack', await till.post(`/bills/${bill.id}/credit-notes`, body));
    },
    /** Money owed back, or paid twice, goes back by hand. */
    handBack: async () => {
      const row = rng.pick(await billsHere());
      if (!row) return;
      const read = await r.owner.get(`/bills/${row.id}`);
      if (!check('readBill', read)) return;
      const bill = read.body.bill as Bill;
      const payment = rng.pick(
        bill.payments.filter((p) => p.status === 'succeeded' && p.verification !== 'gateway' && p.refundable_paise > 0),
      );
      const owed =
        payment &&
        Math.min(payment.is_excess ? payment.refundable_paise : bill.refund_due_paise, payment.refundable_paise);
      if (!payment || !owed) return;
      const body = { amount_paise: owed, reason: 'Random', approval };
      check('handBack', await till.post(`/payments/${payment.id}/refunds`, body));
    },
    call: async () => {
      const guest = rng.pick(guests);
      if (guest) check('call', await guest.phone.post('/public/service-requests', { kind: 'call_waiter' }));
    },
    resolve: async () => {
      const s = staff();
      const request = rng.pick(seen(s).inbox?.requests ?? []);
      if (request) check('resolve', await s.client.post(`/service-requests/${request.id}/resolve`));
    },
    drop: async () => {
      counts.drop = (counts.drop ?? 0) + 1;
      rng.pick(sources.filter((s) => s.readyState === 1))?.drop();
    },
    outage: async () => {
      counts.outage = (counts.outage ?? 0) + 1;
      const s = rng.pick([...staffScreens, ...guests.flatMap((g) => g.screen ?? [])]);
      if (!s) return;
      if (rng.chance(0.5)) s.line.refuseNext = true;
      s.line.down = true;
      for (const source of sources) if (source.line === s.line) source.drop();
      setTimeout(() => (s.line.down = false), 200 + rng.int(800));
    },
  };
  const weights: [string, number][] = [
    ['seat', 4],
    ['guestOrder', 10],
    ['waiterOrder', 10],
    ['accept', 6],
    ['reject', 2],
    ['cancel', 4],
    ['transfer', 3],
    ['merge', 3],
    ['release', 2],
    ['close', 3],
    ['latePay', 2],
    ['giveBack', 2],
    ['handBack', 2],
    ['call', 2],
    ['resolve', 2],
    ['drop', 3],
    ['outage', 1],
  ];
  const sum = weights.reduce((s, [, w]) => s + w, 0);
  const choose = () => {
    let n = rng.next() * sum;
    for (const [name, w] of weights) {
      n -= w;
      if (n < 0) return name;
    }
    return 'seat';
  };

  // ── Every screen must match the database once things are quiet ──
  const allScreens = () => [...staffScreens, ...guests.flatMap((g) => g.screen ?? [])];
  const truth = async (s: (typeof staffScreens)[number]) => {
    const values: Record<string, unknown> = {};
    for (const { key } of s.observers) {
      const load = staffScreens.includes(s) ? staffQueries(r.owner)[key as 'floor'] : null;
      values[key] = load ? await load() : await guestVisit(s.client);
    }
    return values;
  };
  const differences = async () => {
    const wrong: string[] = [];
    for (const [i, s] of allScreens().entries()) {
      const want = await truth(s);
      for (const { key } of s.observers) {
        const have = s.queryClient.getQueryData([key]);
        if (!isDeepStrictEqual(have, want[key])) {
          wrong.push(
            `screen ${i} ${key}${
              process.env.DEBUG
                ? `
  have ${JSON.stringify(have)}
  want ${JSON.stringify(want[key])}`
                : ''
            }`,
          );
        }
      }
    }
    return wrong;
  };
  /** Waits up to 3 seconds for the screens to catch up, as a person would glance again. */
  const settle = async (when: string) => {
    let wrong = await differences();
    for (const start = Date.now(); wrong.length && Date.now() - start < 3_000; wrong = await differences()) {
      await sleep(30);
    }
    if (wrong.length && process.env.DEBUG) {
      const q = async (text: string) => (await db.query(text, [r.branchId])).rows;
      console.log(
        await q(
          `select id, table_id, table_session_id, guest_session_id, resolved_at from app.service_requests where branch_id = $1`,
        ),
        await q(
          `select seq, type, entity_id, table_session_id from app.domain_events where branch_id = $1 order by seq desc limit 12`,
        ),
        await q(`select id, table_session_id from app.guest_sessions where branch_id = $1`),
      );
    }
    if (wrong.length) throw new Error(`Seed ${seed}: out of date ${when}: ${wrong.join(', ')}`);
  };

  try {
    // Wait for the first data, as a person waits for the screen.
    await until(() => staffScreens.every((s) => seen(s).floor && seen(s).inbox && seen(s).history), 5_000);
    for (let done = 0; done < steps; ) {
      const together = 1 + rng.int(4);
      const names = Array.from({ length: together }, choose);
      await Promise.all(names.map((name) => actions[name]?.()));
      done += together;
      // Checking after every round: a missed refresh must not hide behind a later one.
      await settle(`after ${names.join(', ')} (step ${done})`);
    }
    for (const s of allScreens()) s.line.down = false;
    // Webhooks that never came are found by the check job.
    await checkGatewayPayments(server.deps, '0 seconds');
    await settle('at the end');
    await invariants(db, r.branchId, created, seed);
    await money(db, r.branchId, fake, seed);
    return { actions: counts, orders: created.size };
  } finally {
    for (const s of [...staffScreens, ...guests.flatMap((g) => g.screen ?? [])]) s.stop();
    for (const source of sources) source.close();
  }
}

/** Seconds waited change by themselves; they are not what is compared. */
function withoutClock(visit: unknown) {
  const v = visit as { orders: { waiting_seconds?: number }[] };
  return { ...v, orders: v.orders.map(({ waiting_seconds, ...o }) => o) };
}

async function until(condition: () => boolean, ms: number) {
  for (const start = Date.now(); !condition(); await sleep(20)) {
    if (Date.now() - start > ms) throw new Error('The screens never loaded');
  }
}

async function invariants(db: pg.Pool, branchId: string, created: Set<string>, seed: number) {
  const fail = (what: string, rows: unknown) => {
    throw new Error(`Seed ${seed}: ${what}: ${JSON.stringify(rows)}`);
  };
  const orders = await db.query<{ id: string }>('select id from app.orders where branch_id = $1', [branchId]);
  const stored = new Set(orders.rows.map((o) => o.id));
  if (
    orders.rows.length !== stored.size ||
    stored.size !== created.size ||
    [...created].some((id) => !stored.has(id))
  ) {
    fail('orders lost or doubled', { stored: stored.size, created: created.size });
  }
  const rules: [string, string][] = [
    [
      'orders on a visit that was joined into another',
      `select o.id from app.orders o join app.table_sessions s on s.id = o.table_session_id
       where o.branch_id = $1 and s.status = 'merged'`,
    ],
    [
      'guests on a joined visit',
      `select g.id from app.guest_sessions g join app.table_sessions s on s.id = g.table_session_id
       where g.branch_id = $1 and s.status = 'merged'`,
    ],
    [
      'a live visit without a table, or an ended one with a table',
      `select s.id from app.table_sessions s where s.branch_id = $1
       and (s.status in ('open', 'billing')) <> exists (
         select 1 from app.table_session_tables t where t.session_id = s.id and t.released_at is null)`,
    ],
    [
      'a visit merged into one that is not live, or into itself',
      `select s.id from app.table_sessions s join app.table_sessions m on m.id = s.merged_into_id
       where s.branch_id = $1 and (m.id = s.id or (m.status = 'merged' and m.merged_into_id = s.id))`,
    ],
    [
      'a cancelled order with a dish left, or an accepted one with nothing left',
      `select o.id from app.orders o where o.branch_id = $1 and (
         (o.status = 'cancelled' and exists (
           select 1 from app.order_items i where i.order_id = o.id and i.quantity > i.cancelled_quantity))
         or (o.status = 'confirmed' and not exists (
           select 1 from app.order_items i where i.order_id = o.id and i.quantity > i.cancelled_quantity)))`,
    ],
    [
      'cancelled dishes without a record',
      `select i.id from app.order_items i join app.orders o on o.id = i.order_id where o.branch_id = $1
       and i.cancelled_quantity <> coalesce((
         select sum(x.quantity) from app.order_item_cancellations x where x.order_item_id = i.id), 0)`,
    ],
    [
      'an open call at a free table that came from a visit',
      `select r.id from app.service_requests r where r.branch_id = $1 and r.resolved_at is null
       and r.table_session_id is not null and not exists (
         select 1 from app.table_session_tables t where t.table_id = r.table_id and t.released_at is null)`,
    ],
  ];
  for (const [what, query] of rules) {
    const { rows } = await db.query(query, [branchId]);
    if (rows.length) fail(what, rows);
  }
}

/**
 * No step may create or hide money: every paisa the gateway took is a payment, once; no bill
 * is credited or paid beyond its total; nothing is refunded beyond what was paid.
 */
async function money(db: pg.Pool, branchId: string, fake: FakeGateway, seed: number) {
  const fail = (what: string, rows: unknown) => {
    throw new Error(`Seed ${seed}: ${what}: ${JSON.stringify(rows)}`);
  };
  const qrs = await db.query<{ provider_order_id: string; provider_payment_id: string | null; amount_paise: string }>(
    `select provider_order_id, provider_payment_id, amount_paise from app.payments
     where branch_id = $1 and provider_order_id is not null`,
    [branchId],
  );
  const recorded = new Map(
    qrs.rows.filter((p) => p.provider_payment_id).map((p) => [p.provider_payment_id, Number(p.amount_paise)]),
  );
  const taken: [string, number][] = [];
  for (const qrId of new Set(qrs.rows.map((p) => p.provider_order_id))) {
    for (const p of fake.qrs.get(qrId)?.payments ?? []) if (p.captured) taken.push([p.id, p.amount_paise]);
  }
  const lost = taken.filter(([id, amount]) => recorded.get(id) !== amount);
  if (lost.length || recorded.size !== taken.length) {
    fail('gateway money not recorded exactly once', { lost, recorded: recorded.size, taken: taken.length });
  }
  const rules: [string, string][] = [
    [
      'a bill credited beyond its total',
      `select b.id from app.bills b where b.branch_id = $1
       and coalesce((select sum(c.total_paise) from app.credit_notes c where c.bill_id = b.id), 0) > b.total_paise`,
    ],
    [
      // After a credit note the bill may owe the guest money back, but never more than its total is kept.
      'a bill paid beyond its total',
      `select b.id from app.bills b where b.branch_id = $1 and app.bill_paid_net(b.id, null) > b.total_paise`,
    ],
    [
      'more handed back for credit notes than they credit',
      `select b.id from app.bills b where b.branch_id = $1
       and coalesce((select sum(f.amount_paise) from app.refunds f join app.payments p on p.id = f.payment_id
                     where p.bill_id = b.id and not p.is_excess and f.status not in ('failed', 'cancelled')), 0)
           > app.bill_credited(b.id)`,
    ],
    [
      'a payment refunded beyond what was paid',
      `select p.id from app.payments p where p.branch_id = $1
       and coalesce((select sum(f.amount_paise) from app.refunds f where f.payment_id = p.id
                     and f.status not in ('failed', 'cancelled')), 0) > p.amount_paise + p.tip_paise`,
    ],
    [
      'a refund of money that never arrived',
      `select f.id from app.refunds f join app.payments p on p.id = f.payment_id
       where f.branch_id = $1 and p.status <> 'succeeded'`,
    ],
    [
      'a closed visit whose bill is still owed',
      `select b.id from app.bills b join app.table_sessions s on s.id = b.table_session_id
       join app.v_bill_balance v on v.bill_id = b.id
       where b.branch_id = $1 and b.status = 'issued' and s.status = 'closed' and v.due_paise > 0`,
    ],
    [
      'a credit note on a bill nobody paid',
      `select c.id from app.credit_notes c where c.branch_id = $1 and not exists (
         select 1 from app.payments p where p.bill_id = c.bill_id and p.status = 'succeeded')`,
    ],
  ];
  for (const [what, query] of rules) {
    const { rows } = await db.query(query, [branchId]);
    if (rows.length) fail(what, rows);
  }
}
