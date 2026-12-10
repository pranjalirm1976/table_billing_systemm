// Phase 8: the first-day checklist, and taking every record out (docs/architecture/07).

import { inflateRawSync } from 'node:zlib';
import type { Setup } from '@pos/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { csvCell } from '../src/modules/setup/index.ts';
import { category, dish, newRestaurant, ok, startApp } from './helpers.ts';

let server: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => {
  server = await startApp();
});
afterAll(async () => {
  await server.stop();
});

/** Reads a ZIP archive into its files, from the central directory. */
function unzip(archive: Buffer) {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  const files = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    const packed = archive.readUInt32LE(at + 20);
    const nameLength = archive.readUInt16LE(at + 28);
    const extra = archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const local = archive.readUInt32LE(at + 42);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    files.set(name, inflateRawSync(archive.subarray(start, start + packed)).toString('utf8'));
    at += 46 + nameLength + extra;
  }
  return files;
}

const done = (setup: Setup) =>
  setup.steps
    .filter((s) => s.done)
    .map((s) => s.key)
    .sort();

describe('first-day checklist', () => {
  it('follows what the restaurant has done, and keeps what only the owner can know', async () => {
    const r = await newRestaurant(server.client);
    const path = `/setup?branch_id=${r.branchId}`;
    const first: Setup = await ok(r.owner.get(path));
    expect(done(first)).toEqual([]);
    expect(first.steps.filter((s) => s.optional).map((s) => s.key)).toEqual(['printer', 'qr']);

    await ok(
      r.owner.patch(`/branches/${r.branchId}`, {
        address: '12 Car Street',
        phone: '9876543210',
        fssai_number: '12345678901234',
      }),
    );
    await ok(r.owner.patch(`/branches/${r.branchId}`, { upi_vpa: 'spice@okaxis' }));
    const mains = (await ok(r.owner.post('/menu/categories', category('Mains')))).id;
    await ok(r.owner.post('/menu/items', dish(mains, 'Dal Makhani')));
    await ok(r.owner.post('/tables', { branch_id: r.branchId, area_id: null, seats: 4, labels: ['1'] }));
    await r.addWithPin('waiter', '1357');
    await r.enrol('Counter', 'pos');
    expect(done(await ok(r.owner.get(path)))).toEqual(['business', 'device', 'menu', 'payments', 'staff', 'tables']);

    const ticked: Setup = await ok(
      r.owner.put('/setup', { branch_id: r.branchId, no_gst: true, backup_internet: true }),
    );
    expect(ticked.confirmed).toEqual({ no_gst: true, backup_internet: true });
    expect(done(ticked)).toContain('gst');
    const dismissed: Setup = await ok(r.owner.put('/setup', { branch_id: r.branchId, dismissed: true }));
    expect(dismissed).toMatchObject({ dismissed: true, confirmed: { no_gst: true, backup_internet: true } });

    const other = await newRestaurant(server.client);
    expect((await other.owner.get(path)).status).toBe(404);
  });
});

describe('data export', () => {
  it('gives the owner every record as spreadsheets, without secrets or other restaurants', async () => {
    const r = await newRestaurant(server.client, 'Exported Mess');
    const mains = (await ok(r.owner.post('/menu/categories', category('Mains')))).id;
    await ok(r.owner.post('/menu/items', dish(mains, '=HYPERLINK("x")')));
    await r.addWithPin('waiter', '1357');
    const other = await newRestaurant(server.client, 'Secret Neighbour');
    await ok(other.owner.post('/menu/categories', category('Neighbour curries')));

    const response = await r.owner.get('/export');
    expect(response.status).toBe(200);
    const files = unzip(response.body as Buffer);
    expect(files.get('README.txt')).toContain('Exported Mess: all records');
    expect(files.get('menu_items.csv')).toContain(`"'=HYPERLINK(""x"")"`);
    expect(files.get('orders.csv')?.split('\r\n')[0]).toContain('created_at'); // header even when empty
    const staff = files.get('staff_members.csv') ?? '';
    expect(staff.split('\r\n')[0]).not.toMatch(/pin_hash|pin_failed/);
    expect(staff).toContain('A waiter');
    const everything = [...files.values()].join('\n');
    expect(everything).not.toContain('Neighbour curries');
    expect(everything).not.toContain('Secret Neighbour');
    expect((await ok(r.owner.get('/audit-logs?limit=1'))).entries[0].action).toBe('data.exported');

    const managerId = await r.addWithPin('manager', '5937');
    const till = (await r.enrol('Till', 'pos')).client;
    await ok(till.post('/device/pin-login', { staff_id: managerId, pin: '5937' }));
    expect((await till.get('/export')).status).toBe(403);
  });

  it('writes cells a spreadsheet cannot misread', () => {
    expect(csvCell(null)).toBe('');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('-5 off')).toBe(`'-5 off`);
    expect(csvCell(-5)).toBe('-5');
    expect(csvCell({ a: 1 })).toBe('"{""a"":1}"');
    expect(csvCell(new Date('2026-12-10T00:00:00Z'))).toBe('2026-12-10T00:00:00.000Z');
  });
});
