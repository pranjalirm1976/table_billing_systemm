// The print agent against the real API and fake network printers.
// docs/architecture/07, Phase 5: unplugged, out of paper, restarted mid-job, 100 orders once each.
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import type { Menu } from '@pos/contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { category, dish, newRestaurant, ok, ownerSql, startApp } from '../../api/test/helpers.ts';
import { Agent, enrol } from '../src/agent.ts';
import { plain, render, wrap } from '../src/escpos.ts';

let server: Awaited<ReturnType<typeof startApp>>;
let db: pg.Pool;
let api: string;
beforeAll(async () => {
  server = await startApp();
  db = ownerSql();
  await server.app.listen({ port: 0, host: '127.0.0.1' });
  api = `http://127.0.0.1:${(server.app.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await db.end();
  await server.stop();
});

/** Listens like a network printer and keeps every print it receives. */
class FakePrinter {
  prints: string[] = [];
  /** The answer to "is there paper?": null never answers, 0x60 says the roll is empty. */
  status: number | null = 0x12;
  #server: net.Server | null = null;
  port = 0;

  async plugIn() {
    const server = net.createServer((socket) => {
      const chunks: Buffer[] = [];
      socket.on('data', (data: Buffer) => {
        let chunk = data;
        if (chunk[0] === 0x10 && chunk[1] === 0x04) {
          if (this.status !== null) socket.write(Buffer.from([this.status]));
          chunk = chunk.subarray(3);
        }
        if (chunk.length) chunks.push(chunk);
      });
      socket.on('end', () => {
        const all = Buffer.concat(chunks);
        if (all.length) this.prints.push(all.toString('latin1'));
        socket.end();
      });
    });
    this.#server = server;
    await new Promise<void>((resolve) => server.listen(this.port, '127.0.0.1', resolve));
    this.port = (server.address() as AddressInfo).port;
  }

  async unplug() {
    await new Promise((resolve) => this.#server?.close(resolve));
  }

  get address() {
    return `127.0.0.1:${this.port}`;
  }

  tickets() {
    return this.prints.flatMap((p) => [...p.matchAll(/Ticket (\d+)/g)].map((m) => Number(m[1])));
  }
}

async function restaurant() {
  const r = await newRestaurant(server.client);
  const add = async (path: string, body: object) => (await ok(r.owner.post(path, body))).id as string;
  const mains = await add('/menu/categories', category('Mains'));
  const tandoor = (
    await ok(r.owner.post('/kitchen/stations', { branch_id: r.branchId, name: 'Tandoor', late_after_minutes: 15 }))
  ).station.id as string;
  const { stations } = await ok(r.owner.get(`/kitchen/stations?branch_id=${r.branchId}`));
  const main = stations.find((s: { is_default: boolean }) => s.is_default).id as string;
  await add('/menu/items', dish(mains, 'Paneer Tikka', { station: { branch_id: r.branchId, station_id: tandoor } }));
  await add('/menu/items', dish(mains, 'Dal Makhani'));
  const labels = Array.from({ length: 20 }, (_, i) => String(i + 1));
  await ok(r.owner.post('/tables', { branch_id: r.branchId, area_id: null, seats: 4, labels }));
  const tables = (await ok(r.owner.get(`/branches/${r.branchId}/floor`))).tables as { id: string }[];
  const menu: Menu = await ok(r.owner.get(`/menu?branch_id=${r.branchId}`));
  const variant = (name: string) => menu.dishes.find((d) => d.name === name)?.variants[0]?.id as string;

  const phone = (await r.enrol('Waiter phone', 'waiter')).client;
  await ok(phone.post('/device/pin-login', { staff_id: await r.addWithPin('waiter'), pin: '4821' }));
  const order = (table: number, items: { name: string; quantity: number }[]) =>
    ok(
      phone.post('/orders', {
        client_request_id: crypto.randomUUID(),
        table_id: tables[table % tables.length]?.id,
        session_id: null,
        guest_count: null,
        items: items.map((i) => ({
          variant_id: variant(i.name),
          quantity: i.quantity,
          option_ids: [],
          instructions: null,
        })),
        taken_seconds_ago: 0,
        taken_by: null,
      }),
    );
  const printerAt = async (printer: FakePrinter, name: string, station: string) =>
    add('/printers', { branch_id: r.branchId, name, address: printer.address, paper_mm: 80, station_id: station });
  const startAgent = async () => {
    const { code } = await ok(
      r.owner.post('/devices/enrolment-codes', { name: 'Back office PC', kind: 'print_agent', branch_id: r.branchId }),
    );
    const log: string[] = [];
    const agent = new Agent({ api, secret: await enrol(api, code), wait: 1, log: (m) => log.push(m) });
    void agent.start();
    return { agent, log };
  };
  const jobs = async () =>
    (
      await db.query<{ status: string; last_error: string | null }>(
        'select status, last_error from app.print_jobs where restaurant_id = $1 order by created_at',
        [r.me.restaurant.id],
      )
    ).rows;
  const settled = async (status: string, count: number) => {
    for (let i = 0; i < 200; i++) {
      const all = await jobs();
      if (all.length === count && all.every((j) => j.status === status)) return all;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Jobs did not settle: ${JSON.stringify(await jobs())}`);
  };
  return { ...r, tandoor, main, order, printerAt, startAgent, jobs, settled };
}

describe('the printed page', () => {
  it('keeps to plain characters and the paper width', () => {
    expect(plain('Crème brûlée ₹280 – “hot”\u0007')).toBe('Creme brulee Rs 280 - "hot"?');
    expect(wrap('Paneer Butter Masala with extra gravy', 16)).toEqual(['Paneer Butter', 'Masala with', 'extra gravy']);
    expect(wrap('Supercalifragilistic', 8)).toEqual(['Supercal', 'ifragili', 'stic']);
    const page = render([{ text: 'Table 4', big: true }, { rule: true }], 58, true).toString('latin1');
    expect(page).toContain('DUPLICATE');
    expect(page).toContain('-'.repeat(32));
    expect(page.startsWith('\x1b@')).toBe(true);
  });
});

describe('the agent', () => {
  it('prints 100 orders exactly once, each on its station’s printer', async () => {
    const r = await restaurant();
    const tandoor = new FakePrinter();
    const kitchen = new FakePrinter();
    await tandoor.plugIn();
    await kitchen.plugIn();
    await r.printerAt(tandoor, 'Tandoor printer', r.tandoor);
    await r.printerAt(kitchen, 'Kitchen printer', r.main);
    const { agent } = await r.startAgent();
    try {
      for (let batch = 0; batch < 10; batch++) {
        await Promise.all(
          Array.from({ length: 10 }, (_, i) => {
            const n = batch * 10 + i;
            const items = [
              ...(n % 3 !== 1 ? [{ name: 'Paneer Tikka', quantity: 1 + (n % 2) }] : []),
              ...(n % 3 !== 0 ? [{ name: 'Dal Makhani', quantity: 1 }] : []),
            ];
            return r.order(n, items);
          }),
        );
      }
      const { rows } = await db.query<{ ticket_no: number; station_id: string }>(
        'select ticket_no, station_id from app.kitchen_tickets where restaurant_id = $1',
        [r.me.restaurant.id],
      );
      await r.settled('printed', rows.length);
      const expected = (station: string) =>
        rows
          .filter((t) => t.station_id === station)
          .map((t) => t.ticket_no)
          .sort((a, b) => a - b);
      expect(tandoor.tickets().sort((a, b) => a - b)).toEqual(expected(r.tandoor));
      expect(kitchen.tickets().sort((a, b) => a - b)).toEqual(expected(r.main));
      expect(expected(r.tandoor).length + expected(r.main).length).toBe(rows.length);
      expect([...tandoor.prints, ...kitchen.prints].some((p) => p.includes('DUPLICATE'))).toBe(false);
    } finally {
      await agent.stop();
      await tandoor.unplug();
      await kitchen.unplug();
    }
  });

  it('reports an unplugged printer, and prints once when it is back and someone taps "Print again"', async () => {
    const r = await restaurant();
    const printer = new FakePrinter();
    await printer.plugIn();
    const printerId = await r.printerAt(printer, 'Tandoor printer', r.tandoor);
    await printer.unplug();
    const { agent } = await r.startAgent();
    try {
      await r.order(1, [{ name: 'Paneer Tikka', quantity: 1 }]);
      const [failed] = await r.settled('failed', 1);
      expect(failed?.last_error).toBe('Could not reach the printer. Is it on and connected?');
      await printer.plugIn(); // same address
      await ok(r.owner.post(`/printers/${printerId}/retry`));
      await r.settled('printed', 1);
      expect(printer.tickets()).toEqual([1]);
    } finally {
      await agent.stop();
      await printer.unplug();
    }
  });

  it('says when the paper has run out', async () => {
    const r = await restaurant();
    const printer = new FakePrinter();
    printer.status = 0x72;
    await printer.plugIn();
    await r.printerAt(printer, 'Tandoor printer', r.tandoor);
    const { agent } = await r.startAgent();
    try {
      await r.order(1, [{ name: 'Paneer Tikka', quantity: 1 }]);
      expect((await r.settled('failed', 1))[0]?.last_error).toBe('Out of paper');
      expect(printer.prints).toEqual([]);
    } finally {
      await agent.stop();
      await printer.unplug();
    }
  });

  it('prints a job again, marked DUPLICATE, when an agent took it and was restarted', async () => {
    const r = await restaurant();
    const printer = new FakePrinter();
    await printer.plugIn();
    await r.printerAt(printer, 'Tandoor printer', r.tandoor);
    await r.order(1, [{ name: 'Paneer Tikka', quantity: 1 }]);
    // An agent takes the job, and the power goes before it says whether it printed.
    const first = await r.startAgent();
    await r.settled('printed', 1);
    await first.agent.stop();
    expect(printer.tickets()).toEqual([1]);
    await db.query(
      `update app.print_jobs set status = 'sent', sent_at = now() - interval '61 seconds' where restaurant_id = $1`,
      [r.me.restaurant.id],
    );
    const second = await r.startAgent();
    try {
      await r.settled('printed', 1);
      expect(printer.tickets()).toEqual([1, 1]);
      expect(printer.prints[1]).toContain('DUPLICATE');
    } finally {
      await second.agent.stop();
      await printer.unplug();
    }
  });

  it('keeps asking while the restaurant system is unreachable, and is refused once removed', async () => {
    const log: string[] = [];
    const lost = new Agent({ api: 'http://127.0.0.1:1', secret: 'x', wait: 1, log: (m) => log.push(m) });
    void lost.start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await lost.stop();
    expect(log[0]).toMatch(/^No connection to the restaurant system/);

    const r = await restaurant();
    const { agent, log: said } = await r.startAgent();
    const devices = await ok(r.owner.get('/devices'));
    const id = devices.devices.find((d: { kind: string }) => d.kind === 'print_agent').id;
    await ok(r.owner.send('DELETE', `/devices/${id}`));
    for (let i = 0; i < 50 && !said.some((m) => m.includes('Enrol it again')); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await agent.stop();
    expect(said.some((m) => m.includes('Enrol it again'))).toBe(true);
  });
});
