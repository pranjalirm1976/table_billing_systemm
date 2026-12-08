import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CODE, newEmail, newRestaurant, ok, ownerSql, PASSWORD, signUp, startApp } from './helpers.ts';

let server: Awaited<ReturnType<typeof startApp>>;
const db = ownerSql();
beforeAll(async () => {
  server = await startApp();
});
afterAll(async () => {
  await db.end();
  await server.stop();
});

describe('sign-up and login', () => {
  it('creates a restaurant with a trial and signs the owner in', async () => {
    const { me } = await newRestaurant(server.client, 'Café Müller & Sons');
    expect(me.restaurant.name).toBe('Café Müller & Sons');
    expect(me.staff.role_key).toBe('owner');
    expect(me.subscription).toMatchObject({ status: 'trialing', plan_name: 'Professional' });
    expect(me.subscription.entitlements.qr_ordering).toBe(true);
    const days = (Date.parse(me.subscription.current_period_end) - Date.now()) / 86_400_000;
    expect(days).toBeCloseTo(14, 1);
  });

  it('accepts a name written in Hindi', async () => {
    const { me } = await newRestaurant(server.client, 'मसाला घर');
    expect(me.restaurant.name).toBe('मसाला घर');
  });

  it('refuses a wrong code and a wrong password', async () => {
    const client = server.client();
    const person = { email: newEmail(), password: PASSWORD, full_name: 'Asha' };
    await ok(client.post('/auth/signup', person));
    const verify = await client.post('/auth/signup/verify', { ...person, code: '000000' });
    expect(verify.code).toBe('CODE_INVALID');
    const login = await client.post('/auth/login', { email: person.email, password: 'something else' });
    expect(login.code).toBe('WRONG_LOGIN');
    expect((await client.get('/auth/me')).status).toBe(401);
  });

  it('lets someone finish whose restaurant was not created', async () => {
    const client = server.client();
    const email = newEmail();
    expect((await signUp(client, email)).code).toBe('NO_RESTAURANT');
    const login = { email, password: PASSWORD };
    expect((await client.post('/auth/login', login)).code).toBe('NO_RESTAURANT');
    const body = { ...login, restaurant: { name: 'Late Start', state_code: '07' } };
    await ok(client.post('/auth/restaurants', body));
    await ok(client.post('/auth/restaurants', body)); // signs in again, creates nothing
    expect((await ok(client.get('/auth/me'))).restaurant.name).toBe('Late Start');
    const { rows } = await db.query(`select count(*)::int as n from app.restaurants where name = 'Late Start'`);
    expect(rows[0].n).toBe(1);
  });

  it('creates one restaurant when the button is pressed three times', async () => {
    const email = newEmail();
    await signUp(server.client(), email);
    const body = { email, password: PASSWORD, restaurant: { name: 'Triple Tap', state_code: '07' } };
    await Promise.all([1, 2, 3].map(() => server.client().post('/auth/restaurants', body)));
    const { rows } = await db.query(`select count(*)::int as n from app.restaurants where name = 'Triple Tap'`);
    expect(rows[0].n).toBe(1);
  });

  it('ends the session on logout and on password reset', async () => {
    const { owner, email } = await newRestaurant(server.client);
    const copy = server.client();
    copy.cookies = { ...owner.cookies };
    await ok(owner.post('/auth/logout'));
    expect((await copy.get('/auth/me')).status).toBe(401);

    await ok(owner.post('/auth/login', { email, password: PASSWORD }));
    await ok(copy.post('/auth/password-reset/confirm', { email, code: CODE, password: 'a brand new password' }));
    expect((await owner.get('/auth/me')).status).toBe(401);
  });

  it('limits guesses per account, whatever address they come from', async () => {
    const email = newEmail();
    const answers: number[] = [];
    for (let i = 0; i < 11; i++) {
      answers.push((await server.client().post('/auth/login', { email, password: 'x' })).status);
    }
    expect(answers.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(answers[10]).toBe(429);
  });

  it('refuses changes coming from another website', async () => {
    const { owner } = await newRestaurant(server.client);
    const response = await owner.post('/auth/logout', undefined, { origin: 'https://evil.test' });
    expect(response.code).toBe('ORIGIN_NOT_ALLOWED');
    expect((await owner.get('/auth/me')).status).toBe(200);
  });
});

describe('invitations', () => {
  it('makes the owner of the invited email address a manager', async () => {
    const { owner, role, branchId, me } = await newRestaurant(server.client);
    const email = newEmail('manager');
    const invite = { display_name: 'Meera', role_id: role('manager'), branch_ids: [branchId], email };
    const { staff } = await ok(owner.post('/staff', invite));
    expect(staff.status).toBe('invited');
    expect((await owner.post('/staff', invite)).code).toBe('EMAIL_IN_USE');

    const manager = server.client();
    await ok(signUp(manager, email));
    const their = await ok(manager.get('/auth/me'));
    expect(their.restaurant.id).toBe(me.restaurant.id);
    expect(their.staff).toMatchObject({ role_key: 'manager', display_name: 'Meera' });
  });

  it('does not accept an invitation that was withdrawn', async () => {
    const r = await newRestaurant(server.client);
    const email = newEmail('withdrawn');
    const { staff } = await ok(
      r.owner.post('/staff', { display_name: 'X', role_id: r.role('manager'), branch_ids: [r.branchId], email }),
    );
    await ok(r.owner.patch(`/staff/${staff.id}`, { status: 'disabled' }));
    expect((await signUp(server.client(), email)).code).toBe('NO_RESTAURANT');
  });

  it('asks which restaurant when someone works in two', async () => {
    const [one, two] = [await newRestaurant(server.client, 'One'), await newRestaurant(server.client, 'Two')];
    await ok(
      two.owner.post('/staff', {
        display_name: 'Partner',
        role_id: two.role('owner'),
        branch_ids: [],
        email: one.email,
      }),
    );
    const login = { email: one.email, password: PASSWORD };
    const client = server.client();
    const response = await client.post('/auth/login', login);
    expect(response.code).toBe('CHOOSE_RESTAURANT');
    expect(response.body.error.details.restaurants).toHaveLength(2);
    await ok(client.post('/auth/login', { ...login, restaurant_id: two.me.restaurant.id }));
    expect((await ok(client.get('/auth/me'))).restaurant.name).toBe('Two');
    const other = await newRestaurant(server.client);
    expect((await client.post('/auth/login', { ...login, restaurant_id: other.me.restaurant.id })).status).toBe(404);
  });
});

describe('devices and PINs', () => {
  it('signs a waiter in on an enrolled device', async () => {
    const r = await newRestaurant(server.client);
    const id = await r.addWithPin('waiter');
    const { client } = await r.enrol('Waiter phone', 'waiter');
    const home = await ok(client.get('/device'));
    expect(home).toMatchObject({ device: { name: 'Waiter phone' }, staff: [{ id, display_name: 'A waiter' }] });
    expect(JSON.stringify(home)).not.toContain('hash');
    await ok(client.post('/device/pin-login', { staff_id: id, pin: '4821' }));
    const me = await ok(client.get('/auth/me'));
    expect(me.device.name).toBe('Waiter phone');
    expect((await client.get('/staff')).code).toBe('NOT_ALLOWED');
  });

  it('refuses a PIN without an enrolled device', async () => {
    const r = await newRestaurant(server.client);
    const id = await r.addWithPin('waiter');
    const response = await server.client().post('/device/pin-login', { staff_id: id, pin: '4821' });
    expect(response.code).toBe('DEVICE_NOT_ENROLLED');
  });

  it('refuses a PIN of another restaurant', async () => {
    const [a, b] = [await newRestaurant(server.client), await newRestaurant(server.client)];
    const inB = await b.addWithPin('waiter');
    const { client } = await a.enrol();
    expect((await client.post('/device/pin-login', { staff_id: inB, pin: '4821' })).code).toBe('WRONG_PIN');
  });

  it('locks after five wrong PINs, also when they are sent at the same time', async () => {
    const r = await newRestaurant(server.client);
    const id = await r.addWithPin('cashier');
    const { client } = await r.enrol();
    const wrong = await Promise.all(
      Array.from({ length: 8 }, () => client.post('/device/pin-login', { staff_id: id, pin: '0007' })),
    );
    expect(wrong.filter((w) => w.code === 'WRONG_PIN')).toHaveLength(4);
    expect(wrong.filter((w) => w.code === 'PIN_LOCKED')).toHaveLength(4);
    expect((await client.post('/device/pin-login', { staff_id: id, pin: '4821' })).code).toBe('PIN_LOCKED');
    await db.query(`update app.staff_members set pin_locked_until = now() - interval '1 second' where id = $1`, [id]);
    await ok(client.post('/device/pin-login', { staff_id: id, pin: '4821' }));
  });

  it('uses an enrolment code once, and not after it expires', async () => {
    const r = await newRestaurant(server.client);
    const make = () =>
      ok(r.owner.post('/devices/enrolment-codes', { name: 'Till', kind: 'pos', branch_id: r.branchId }));
    const { code } = await make();
    const tries = await Promise.all(
      [1, 2, 3].map(() => server.client().post('/devices/enrol', { code: code.toLowerCase() })),
    );
    expect(tries.map((t) => t.status).sort()).toEqual([200, 401, 401]);
    const late = await make();
    await db.query(`update app.device_enrolment_codes set expires_at = now() where restaurant_id = $1`, [
      r.me.restaurant.id,
    ]);
    expect((await server.client().post('/devices/enrol', { code: late.code })).code).toBe('CODE_INVALID');
  });

  it('cuts off a removed device and everyone signed in on it', async () => {
    const r = await newRestaurant(server.client);
    const id = await r.addWithPin('waiter');
    const { client, id: deviceId } = await r.enrol();
    await ok(client.post('/device/pin-login', { staff_id: id, pin: '4821' }));
    await ok(r.owner.delete(`/devices/${deviceId}`));
    expect((await client.get('/auth/me')).status).toBe(401);
    expect((await client.get('/device')).code).toBe('DEVICE_NOT_ENROLLED');
  });

  it('respects the number of devices in the plan', async () => {
    const r = await newRestaurant(server.client);
    const codes: string[] = [];
    for (let i = 0; i < 9; i++) {
      const body = { name: `Device ${i}`, kind: 'pos', branch_id: r.branchId };
      codes.push((await ok(r.owner.post('/devices/enrolment-codes', body))).code);
    }
    const results = await Promise.all(codes.map((code) => server.client().post('/devices/enrol', { code })));
    expect(results.filter((x) => x.status === 200)).toHaveLength(8);
    expect(results.filter((x) => x.code === 'DEVICE_LIMIT')).toHaveLength(1);
  });
});

describe('who may change whom', () => {
  async function withManager() {
    const r = await newRestaurant(server.client);
    const email = newEmail('manager');
    const { staff } = await ok(
      r.owner.post('/staff', { display_name: 'Meera', role_id: r.role('manager'), branch_ids: [r.branchId], email }),
    );
    const manager = server.client();
    await ok(signUp(manager, email));
    return { ...r, manager, managerId: staff.id as string };
  }

  it('stops a manager from creating or changing an owner', async () => {
    const r = await withManager();
    const waiter = await r.addWithPin('waiter');
    expect((await r.manager.patch(`/staff/${waiter}`, { role_id: r.role('owner') })).code).toBe('ROLE_TOO_HIGH');
    expect((await r.manager.patch(`/staff/${r.me.staff.id}`, { status: 'disabled' })).code).toBe('ROLE_TOO_HIGH');
    expect((await r.manager.put(`/staff/${r.me.staff.id}/pin`, { pin: '4821' })).code).toBe('ROLE_TOO_HIGH');
    expect((await r.manager.patch('/restaurant', { name: 'Mine now' })).code).toBe('NOT_ALLOWED');
    await ok(r.manager.patch(`/staff/${waiter}`, { role_id: r.role('cashier') }));
  });

  it('signs a person out when they are disabled', async () => {
    const r = await withManager();
    await ok(r.owner.patch(`/staff/${r.managerId}`, { status: 'disabled' }));
    expect((await r.manager.get('/auth/me')).status).toBe(401);
  });

  it('never leaves a restaurant without an owner', async () => {
    const r = await newRestaurant(server.client);
    expect((await r.owner.patch(`/staff/${r.me.staff.id}`, { status: 'disabled' })).code).toBe('NOT_YOURSELF');
    const email = newEmail('second');
    const { staff } = await ok(
      r.owner.post('/staff', { display_name: 'Second', role_id: r.role('owner'), branch_ids: [], email }),
    );
    const second = server.client();
    await ok(signUp(second, email));
    // Both owners remove each other at the same moment.
    const results = await Promise.all([
      r.owner.patch(`/staff/${staff.id}`, { status: 'disabled' }),
      second.patch(`/staff/${r.me.staff.id}`, { status: 'disabled' }),
    ]);
    expect(results.filter((x) => x.status === 200)).toHaveLength(1);
  });

  it('lets waiters set only their own PIN', async () => {
    const r = await newRestaurant(server.client);
    const [me, other] = [await r.addWithPin('waiter'), await r.addWithPin('waiter')];
    const { client } = await r.enrol();
    await ok(client.post('/device/pin-login', { staff_id: me, pin: '4821' }));
    expect((await client.put(`/staff/${other}/pin`, { pin: '7391' })).code).toBe('NOT_ALLOWED');
    expect((await client.put(`/staff/${me}/pin`, { pin: '1234' })).code).toBe('INVALID_INPUT');
    await ok(client.put(`/staff/${me}/pin`, { pin: '7391' }));
    await ok(client.post('/device/pin-login', { staff_id: me, pin: '7391' }));
  });
});
