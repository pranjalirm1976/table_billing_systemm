import type { Floor } from '@pos/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newRestaurant, ok, startApp } from './helpers.ts';

let server: Awaited<ReturnType<typeof startApp>>;
let r: Awaited<ReturnType<typeof newRestaurant>>;

beforeAll(async () => {
  server = await startApp();
  r = await newRestaurant(server.client);
  const labels = ['10', '2', '1', 'T-1'];
  await ok(r.owner.post('/tables', { branch_id: r.branchId, area_id: null, seats: 4, labels }));
});
afterAll(() => server.stop());

const floor = (): Promise<Floor> => ok(r.owner.get(`/branches/${r.branchId}/floor`));
const table = async (label: string) => {
  const found = (await floor()).tables.find((t) => t.label === label);
  if (!found) throw new Error(`No table ${label}`);
  return found;
};

describe('tables', () => {
  it('are listed the way people count', async () => {
    expect((await floor()).tables.map((t) => t.label)).toEqual(['1', '2', '10', 'T-1']);
  });

  it('need different names, and are created all or none', async () => {
    const add = (labels: string[]) =>
      r.owner.post('/tables', { branch_id: r.branchId, area_id: null, seats: 4, labels });
    expect((await add(['3', '2'])).body.error.message).toBe('These tables already exist: 2');
    expect((await add(['5', '5'])).code).toBe('ALREADY_EXISTS');
    expect((await floor()).tables).toHaveLength(4);
    expect((await r.owner.patch(`/tables/${(await table('1')).id}`, { label: '2' })).code).toBe('ALREADY_EXISTS');
  });

  it('stay when their area is removed', async () => {
    const { area } = await ok(r.owner.post('/areas', { branch_id: r.branchId, name: 'Terrace' }));
    const { id } = await table('T-1');
    await ok(r.owner.patch(`/tables/${id}`, { area_id: area.id }));
    expect((await table('T-1')).area_id).toBe(area.id);
    await ok(r.owner.delete(`/areas/${area.id}`));
    expect((await table('T-1')).area_id).toBeNull();
  });
});

describe('a visit', () => {
  it('starts once, however many waiters tap', async () => {
    const { id } = await table('1');
    const taps = Array.from({ length: 5 }, () => r.owner.post(`/tables/${id}/sessions`, { guest_count: 3 }));
    const results = await Promise.all(taps);
    expect(results.filter((x) => x.status === 200)).toHaveLength(1);
    expect(results.filter((x) => x.code === 'TABLE_OCCUPIED')).toHaveLength(4);
    expect(await table('1')).toMatchObject({ status: 'occupied', session: { guest_count: 3 } });
  });

  it('protects its table until it ends', async () => {
    const { id, session } = await table('1');
    expect((await r.owner.delete(`/tables/${id}`)).code).toBe('TABLE_OCCUPIED');
    expect((await r.owner.put(`/tables/${id}/manual-status`, { status: 'cleaning' })).code).toBe('TABLE_OCCUPIED');
    await ok(r.owner.patch(`/sessions/${session?.id}`, { guest_count: 5 }));
    expect((await table('1')).session?.guest_count).toBe(5);
    await ok(r.owner.post(`/sessions/${session?.id}/close`));
    expect((await r.owner.post(`/sessions/${session?.id}/close`)).code).toBe('SESSION_CLOSED');
    expect(await table('1')).toMatchObject({ status: 'available', session: null });
  });

  it('ends a reservation', async () => {
    const { id } = await table('2');
    await ok(r.owner.put(`/tables/${id}/manual-status`, { status: 'reserved' }));
    expect((await table('2')).status).toBe('reserved');
    const { session } = await ok(r.owner.post(`/tables/${id}/sessions`, { guest_count: 2 }));
    await ok(r.owner.post(`/sessions/${session.id}/close`));
    expect((await table('2')).status).toBe('available');
  });

  it('can be opened by a waiter, who may not change tables', async () => {
    const { client } = await r.enrol('Phone', 'waiter');
    await ok(client.post('/device/pin-login', { staff_id: await r.addWithPin('waiter'), pin: '4821' }));
    const { id } = await table('10');
    await ok(client.post(`/tables/${id}/sessions`, { guest_count: 2 }));
    expect((await client.patch(`/tables/${id}`, { seats: 8 })).status).toBe(403);
  });

  it('is announced to every screen of the branch', async () => {
    const { events } = await ok(r.owner.get(`/branches/${r.branchId}/changes?after=0`));
    const types = events.map((e: { type: string }) => e.type);
    expect(types).toEqual(expect.arrayContaining(['tables.changed', 'session.opened', 'session.closed']));
  });
});
