// Many people act at once at a few tables while connections drop. Afterwards every screen
// must show what the database holds. docs/architecture/07, Phase 4.
// Used by random.test.ts (a few rounds) and random-run.ts (npm run test:random -- 1000).
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Floor, GuestHome, Inbox, OrderHistory } from '@pos/contracts';
import { QueryClient, QueryObserver } from '@tanstack/query-core';
import { sql } from 'kysely';
import type pg from 'pg';
import { type EventSourceLike, follow } from '../../pos/src/follow.ts';
import { withResolvedTenant } from '../src/db/index.ts';
import { COOKIES } from '../src/http/cookies.ts';
import type { GuestAuth } from '../src/http/routes.ts';
import { sha256 } from '../src/http/secrets.ts';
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
    return answer.status < 300;
  };

  // ── What people do ──
  const staff = () => staffScreens[rng.int(staffScreens.length)] as (typeof staffScreens)[number];
  const tableIn = (floor: Floor | undefined, want: (t: Floor['tables'][number]) => boolean) =>
    rng.pick(floor?.tables.filter(want) ?? []);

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
        const body = { id: crypto.randomUUID(), method: 'upi', amount_paise: bill.due_paise, reference: 'random' };
        check('pay', await r.owner.post(`/bills/${bill.id}/payments`, body));
      }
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
    await settle('at the end');
    await invariants(db, r.branchId, created, seed);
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
