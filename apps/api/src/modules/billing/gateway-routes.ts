// UPI through a payment gateway: the gateway, not a person, confirms the money arrived.
// docs/architecture/04 §4.7. A webhook only says "look now". Money is recorded from what the
// gateway answers when asked, under the same locks as a cashier's payment, so a late,
// repeated, missing, forged or wrong webhook can neither create money nor hide it.
import { randomUUID } from 'node:crypto';
import {
  fakePayBody,
  fakeQrParams,
  type GatewayQr,
  idParams,
  type PaymentAccount,
  paymentAccountBody,
  paymentQrBody,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { type Tx, withResolvedTenant, withTenant } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError, found } from '../../http/errors.ts';
import { staffRoute } from '../../http/routes.ts';
import type { StaffAuth } from '../../http/session.ts';
import { writeAudit } from '../audit/index.ts';
import { emitEvent } from '../events/index.ts';
import { loadSubscription } from '../tenancy/index.ts';
import { type FakeGateway, type Gateway, type GatewayAccount, QR_MINUTES, seal, unseal } from './gateway.ts';
import { loadBills } from './read.ts';
import { closeIfSettled, lockBill } from './settle.ts';

export function gatewayRoutes(app: FastifyInstance, deps: Deps) {
  const accountView =
    (request: { protocol: string; host: string }) =>
    (row: AccountRow): PaymentAccount => ({
      id: row.id,
      provider: row.provider as PaymentAccount['provider'],
      key_id: row.key_id,
      is_active: row.is_active,
      webhook_url: `${request.protocol}://${request.host}/v1/webhooks/payments/${row.webhook_path_token}`,
      created_at: new Date(row.created_at).toISOString(),
    });

  // ── Settings ──────────────────────────────────────────────────────────────

  staffRoute(app, deps, {
    method: 'GET',
    url: '/payment-accounts',
    access: 'settings.manage',
    handler: async ({ tx, request }) => {
      const rows = await tx.selectFrom('payment_accounts').orderBy('created_at', 'desc').selectAll().execute();
      return {
        accounts: rows.map(accountView(request)),
        providers: Object.keys(deps.gateways),
        can_connect: Boolean(deps.config.PAYMENT_SECRETS_KEY),
      };
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/payment-accounts',
    access: 'settings.manage',
    feature: 'gateway_payments',
    body: paymentAccountBody,
    handler: async ({ tx, auth, body, audit, request }) => {
      const key = deps.config.PAYMENT_SECRETS_KEY;
      if (!key) throw new AppError(409, 'NO_SECRETS_KEY', 'This server cannot store gateway keys yet.');
      if (!deps.gateways[body.provider]) {
        throw new AppError(409, 'PROVIDER_NOT_AVAILABLE', 'This payment gateway is not available yet.');
      }
      // One gateway account at a time: connecting a new one retires the old.
      await tx
        .updateTable('payment_accounts')
        .set({ is_active: false, updated_at: sql<Date>`now()` })
        .where('provider', '=', body.provider)
        .where('is_active', '=', true)
        .execute();
      const row = await tx
        .insertInto('payment_accounts')
        .values({
          restaurant_id: auth.restaurantId,
          provider: body.provider,
          key_id: body.key_id,
          secret_ciphertext: seal(key, body.key_secret),
          webhook_secret_ciphertext: seal(key, body.webhook_secret),
          webhook_path_token: randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '').slice(0, 11),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await audit({
        action: 'payment_account.connected',
        entity_type: 'payment_account',
        entity_id: row.id,
        after: { provider: body.provider, key_id: body.key_id },
      });
      return { account: accountView(request)(row) };
    },
  });

  staffRoute(app, deps, {
    method: 'DELETE',
    url: '/payment-accounts/:id',
    access: 'settings.manage',
    params: idParams,
    handler: async ({ tx, params, audit }) => {
      const row = found(
        await tx
          .updateTable('payment_accounts')
          .set({ is_active: false, updated_at: sql<Date>`now()` })
          .where('id', '=', params.id)
          .returning(['provider', 'key_id'])
          .executeTakeFirst(),
        'This account',
      );
      await audit({
        action: 'payment_account.disconnected',
        entity_type: 'payment_account',
        entity_id: params.id,
        after: row,
      });
    },
  });

  /** Whether the till shows the gateway's QR or the restaurant's own UPI QR. */
  staffRoute(app, deps, {
    method: 'GET',
    url: '/payment-gateway',
    access: 'any_staff',
    // Without the feature in the plan the till offers the restaurant's own UPI QR instead.
    handler: async ({ tx }) => ({
      provider: (await loadSubscription(tx)).entitlements.gateway_payments
        ? ((await activeAccount(tx, deps))?.provider ?? null)
        : null,
    }),
  });

  // ── At the till ───────────────────────────────────────────────────────────

  staffRoute(app, deps, {
    method: 'POST',
    url: '/bills/:id/payment-qr',
    access: 'payments.record',
    feature: 'gateway_payments',
    params: idParams,
    body: paymentQrBody,
    handler: async ({ tx, auth, params, body, emit }): Promise<GatewayQr> => {
      const { bill, branchId } = await lockBill(tx, auth, params.id);
      if (bill.status !== 'issued') throw new AppError(409, 'BILL_NOT_PAYABLE', 'This bill was voided.');
      const connected = await activeAccount(tx, deps);
      if (!connected) throw new AppError(409, 'NO_GATEWAY', 'No payment gateway is connected.');
      const { account, gateway } = connected;
      // An earlier QR of this bill: whatever it received counts first, then it is closed.
      const earlier = bill.payments.filter((p) => p.status === 'pending' || p.status === 'initiated');
      for (const p of earlier) await check(tx, deps, p.id, auth, emit, { replacing: true });
      const fresh = found((await loadBills(tx, { ids: [bill.id] }))[0], 'This bill');
      if (body.amount_paise > fresh.due_paise) {
        throw new AppError(409, 'BILL_OVERPAID', 'That is more than is still due on this bill.', {
          due_paise: fresh.due_paise,
        });
      }
      const id = randomUUID();
      const expires = new Date(Date.now() + QR_MINUTES * 60_000);
      const qr = await gateway.createQr(account, {
        amount_paise: body.amount_paise,
        reference: id,
        description: `Bill ${bill.doc_number}`,
        close_by: expires,
      });
      await tx
        .insertInto('payments')
        .values({
          id,
          restaurant_id: auth.restaurantId,
          branch_id: branchId,
          bill_id: bill.id,
          method: 'upi',
          status: 'pending',
          verification: 'none',
          amount_paise: body.amount_paise,
          payment_account_id: account.id,
          provider_order_id: qr.id,
          recorded_by_staff_id: auth.staffId,
          idempotency_key: id,
          business_date: sql<string>`(select app.business_date(now(), b.timezone, b.business_day_start)
            from app.branches b where b.id = ${branchId})`,
        })
        .execute();
      emit(branchId, 'payment.recorded', bill.id, bill.table_session_id);
      return { payment_id: id, upi: qr.upi, amount_paise: body.amount_paise, expires_at: expires.toISOString() };
    },
  });

  /** "Check now": the cashier asks the gateway instead of waiting for its webhook. */
  staffRoute(app, deps, {
    method: 'POST',
    url: '/payments/:id/check',
    access: 'payments.record',
    params: idParams,
    handler: async ({ tx, auth, params, emit }) => {
      const row = found(
        await tx.selectFrom('payments').where('id', '=', params.id).select('bill_id').executeTakeFirst(),
        'This payment',
      );
      await check(tx, deps, params.id, auth, emit);
      return { bill: (await loadBills(tx, { ids: [row.bill_id] }))[0] };
    },
  });

  // ── From the gateway ──────────────────────────────────────────────────────
  // The exact bytes are needed to check the signature, so this one route reads its body raw.

  app.register(async (raw) => {
    raw.removeAllContentTypeParsers();
    raw.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
    raw.post<{ Params: { token: string } }>(
      '/webhooks/payments/:token',
      { config: { access: 'public', rateLimit: { max: 600, timeWindow: 60_000 } } },
      async (request, reply) => {
        const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
        const outcome = await receiveWebhook(deps, request.params.token, body, request.headers);
        if (outcome === 'unknown') throw new AppError(404, 'NOT_FOUND', 'There is nothing at this address.');
        if (outcome === 'forged') throw new AppError(401, 'BAD_SIGNATURE', 'The signature does not match.');
        return reply.status(200).send({ received: true });
      },
    );
  });

  // ── Tests and demonstrations: a guest pays the fake gateway ────────────────

  const fake = deps.gateways.fake as FakeGateway | undefined;
  if (fake && deps.config.NODE_ENV !== 'production') {
    app.post<{ Params: { qr: string } }>(
      '/dev/fake-gateway/:qr/pay',
      { config: { access: 'public' } },
      async (request) => {
        const { qr } = fakeQrParams.parse(request.params);
        const body = fakePayBody.parse(request.body ?? {});
        const id = qr === 'latest' ? [...fake.qrs.values()].filter((q) => !q.closed).at(-1)?.id : qr;
        if (!id) throw new AppError(404, 'NOT_FOUND', 'No open QR.');
        const webhook = fake.pay(id, body.amount_paise);
        if (!body.deliver) return { delivered: false };
        const answer = await app.inject({
          method: 'POST',
          url: webhook.path,
          headers: webhook.headers,
          payload: webhook.body,
        });
        return { delivered: answer.statusCode === 200 };
      },
    );
  }
}

// ── Checking a payment with the gateway ─────────────────────────────────────

type AccountRow = {
  id: string;
  provider: string;
  key_id: string;
  is_active: boolean;
  webhook_path_token: string;
  created_at: string | Date;
  secret_ciphertext: Buffer;
  webhook_secret_ciphertext: Buffer;
};

function open(deps: Deps, row: AccountRow): { account: GatewayAccount; gateway: Gateway } | null {
  const gateway = deps.gateways[row.provider];
  const key = deps.config.PAYMENT_SECRETS_KEY;
  if (!gateway || !key) return null;
  return {
    gateway,
    account: {
      id: row.id,
      key_id: row.key_id,
      secret: unseal(key, row.secret_ciphertext),
      webhook_secret: unseal(key, row.webhook_secret_ciphertext),
      webhook_path_token: row.webhook_path_token,
    },
  };
}

async function activeAccount(tx: Tx, deps: Deps) {
  const rows = await tx.selectFrom('payment_accounts').where('is_active', '=', true).selectAll().execute();
  for (const row of rows) {
    const opened = open(deps, row);
    if (opened) return { provider: row.provider, ...opened };
  }
  return null;
}

type Emit = (branchId: string, type: string, entityId: string | null, visitId?: string | null) => void;

/**
 * Asks the gateway what arrived on this payment's QR and records it. Safe to run any number
 * of times: a gateway payment is recorded once, by its own id.
 */
async function check(
  tx: Tx,
  deps: Deps,
  paymentId: string,
  auth: StaffAuth,
  emit: Emit,
  { replacing = false }: { replacing?: boolean } = {},
) {
  const row = found(
    await tx.selectFrom('payments').where('id', '=', paymentId).select(['bill_id']).executeTakeFirst(),
    'This payment',
  );
  const { visit, branchId } = await lockBill(tx, auth, row.bill_id);
  const p = await tx
    .selectFrom('payments')
    .where('id', '=', paymentId)
    .selectAll()
    .forUpdate()
    .executeTakeFirstOrThrow();
  if (!p.payment_account_id || !p.provider_order_id) return false;
  const accountRow = await tx
    .selectFrom('payment_accounts')
    .where('id', '=', p.payment_account_id)
    .selectAll()
    .executeTakeFirstOrThrow();
  const opened = open(deps, accountRow);
  if (!opened) return false;
  const { account, gateway } = opened;

  const arrived = (await gateway.paymentsOf(account, p.provider_order_id)).filter((g) => g.captured);
  const known = new Set(
    (
      await tx
        .selectFrom('payments')
        .where('payment_account_id', '=', account.id)
        .where('provider_payment_id', 'in', arrived.length ? arrived.map((g) => g.id) : [''])
        .select('provider_payment_id')
        .execute()
    ).map((r) => r.provider_payment_id),
  );
  let settled = p.status === 'succeeded';
  let changed = false;
  const system = (action: string, after: object) =>
    writeAudit(tx, {
      actor_type: 'system',
      action,
      entity_type: 'bill',
      entity_id: p.bill_id,
      branch_id: branchId,
      after,
    });

  for (const money of arrived.filter((g) => !known.has(g.id))) {
    const bill = found((await loadBills(tx, { ids: [p.bill_id] }))[0], 'This bill');
    if (!settled && money.amount_paise === Number(p.amount_paise)) {
      // The bill was paid another way meanwhile: the money is kept apart, to be handed back.
      const excess = bill.status !== 'issued' || bill.due_paise < money.amount_paise;
      await tx
        .updateTable('payments')
        .set({
          status: 'succeeded',
          verification: 'gateway',
          provider_payment_id: money.id,
          is_excess: excess,
          failure_reason: excess ? 'Arrived after the bill was settled' : null,
          succeeded_at: sql<Date>`now()`,
          updated_at: sql<Date>`now()`,
        })
        .where('id', '=', p.id)
        .execute();
      settled = true;
      await system(excess ? 'payment.excess' : 'payment.recorded', {
        number: bill.doc_number,
        method: 'upi',
        amount_paise: money.amount_paise,
        gateway_payment: money.id,
      });
    } else {
      // Paid twice, or a different amount: recorded, never counted against the bill, and
      // shown as money to hand back. A wrong amount also ends the QR's own payment.
      const different = !settled && money.amount_paise !== Number(p.amount_paise);
      await tx
        .insertInto('payments')
        .values({
          id: randomUUID(),
          restaurant_id: p.restaurant_id,
          branch_id: p.branch_id,
          bill_id: p.bill_id,
          method: 'upi',
          status: 'succeeded',
          verification: 'gateway',
          amount_paise: money.amount_paise,
          payment_account_id: account.id,
          provider_order_id: p.provider_order_id,
          provider_payment_id: money.id,
          is_excess: true,
          failure_reason: different
            ? `A different amount arrived: expected ${Number(p.amount_paise) / 100}`
            : 'Paid twice on the same QR',
          recorded_by_staff_id: p.recorded_by_staff_id,
          idempotency_key: randomUUID(),
          business_date: p.business_date,
          succeeded_at: sql<Date>`now()`,
        })
        .execute();
      if (different) {
        await tx
          .updateTable('payments')
          .set({ status: 'failed', failure_reason: 'A different amount arrived', updated_at: sql<Date>`now()` })
          .where('id', '=', p.id)
          .execute();
        settled = true; // nothing more is expected on this QR
      }
      await system('payment.excess', {
        number: bill.doc_number,
        amount_paise: money.amount_paise,
        gateway_payment: money.id,
      });
    }
    changed = true;
  }

  const expired = Date.now() - new Date(p.created_at).getTime() > QR_MINUTES * 60_000;
  if (!settled && (expired || replacing)) {
    await tx
      .updateTable('payments')
      .set({
        status: 'cancelled',
        failure_reason: replacing ? 'Replaced by a new QR' : 'Not paid in time',
        updated_at: sql<Date>`now()`,
      })
      .where('id', '=', p.id)
      .execute();
    changed = true;
  }
  // A QR that is done with is closed, so nobody can pay it by mistake later.
  if (settled || expired || replacing) await gateway.closeQr(account, p.provider_order_id).catch(() => undefined);
  if (changed) {
    emit(branchId, 'payment.recorded', p.bill_id, visit?.id ?? null);
    if (visit) await closeIfSettled({ tx, auth, emit }, visit);
  }
  return changed;
}

/** Someone the gateway's work is done on behalf of: the cashier who showed the QR, in that branch only. */
async function onBehalf(tx: Tx, paymentId: string): Promise<StaffAuth | null> {
  const p = await tx
    .selectFrom('payments')
    .where('id', '=', paymentId)
    .select(['restaurant_id', 'branch_id', 'recorded_by_staff_id'])
    .executeTakeFirst();
  if (!p?.recorded_by_staff_id) return null;
  return {
    sessionId: '',
    restaurantId: p.restaurant_id,
    staffId: p.recorded_by_staff_id,
    displayName: 'Payment gateway',
    deviceId: null,
    roleKey: 'system',
    roleName: 'System',
    maxDiscountBps: 0,
    permissions: new Set(),
    branchIds: new Set([p.branch_id]),
  };
}

/** Collects events and sends them inside the same transaction, as routes do. */
async function checkAs(tx: Tx, deps: Deps, paymentId: string) {
  // One checker per payment at a time, without waiting: the other one is doing the work.
  const { rows } = await sql<{ ok: boolean }>`select pg_try_advisory_xact_lock(hashtext(${paymentId})) as ok`.execute(
    tx,
  );
  if (!rows[0]?.ok) return false;
  const auth = await onBehalf(tx, paymentId);
  if (!auth) return false;
  const events: Parameters<Emit>[] = [];
  const changed = await check(tx, deps, paymentId, auth, (...event) => void events.push(event));
  for (const event of events) await emitEvent(tx, event[0], event[1], event[2], event[3] ?? null);
  return changed;
}

type Headers = Record<string, string | string[] | undefined>;

/** Stores the event as it came, answers at once, then looks at the gateway. */
export async function receiveWebhook(deps: Deps, token: string, body: Buffer, headers: Headers) {
  type Found = { payment_account_id: string; restaurant_id: string };
  const stored = await withResolvedTenant(
    deps.db,
    async (tx) => (await sql<Found>`select * from app.resolve_webhook(${token})`.execute(tx)).rows[0],
    async (tx, found) => {
      const row = await tx
        .selectFrom('payment_accounts')
        .where('id', '=', found.payment_account_id)
        .selectAll()
        .executeTakeFirstOrThrow();
      const opened = open(deps, row);
      if (!opened?.gateway.genuine(opened.account.webhook_secret, body, headers)) return 'forged' as const;
      let payload: unknown;
      try {
        payload = JSON.parse(body.toString('utf8'));
      } catch {
        return 'forged' as const;
      }
      const event = opened.gateway.readEvent(payload);
      if (!event) return 'forged' as const;
      // A repeat is stored once; the unique key makes the second insert a no-op.
      const saved = await tx
        .insertInto('payment_webhook_events')
        .values({
          restaurant_id: found.restaurant_id,
          payment_account_id: row.id,
          provider_event_id: event.event_id,
          event_type: event.type,
          payload: JSON.stringify(payload),
        })
        .onConflict((oc) => oc.columns(['payment_account_id', 'provider_event_id']).doNothing())
        .returning('id')
        .executeTakeFirst();
      return { saved: saved?.id ?? null, account: row.id, restaurant: found.restaurant_id, qr: event.qr_id };
    },
  );
  if (!stored) return 'unknown' as const;
  if (stored === 'forged') return stored;
  if (stored.saved && stored.qr) await processEvent(deps, stored.restaurant, stored.saved, stored.account, stored.qr);
  return 'received' as const;
}

async function processEvent(deps: Deps, restaurantId: string, eventId: string, accountId: string, qr: string) {
  let error: string | null = null;
  try {
    await withTenant(deps.db, restaurantId, async (tx) => {
      const payment = await tx
        .selectFrom('payments')
        .where('payment_account_id', '=', accountId)
        .where('provider_order_id', '=', qr)
        .orderBy('created_at')
        .select('id')
        .executeTakeFirst();
      if (!payment) throw new Error('No payment of ours has this QR');
      await checkAs(tx, deps, payment.id);
    });
  } catch (caught) {
    error = (caught as Error).message.slice(0, 300);
  }
  await withTenant(deps.db, restaurantId, (tx) =>
    tx
      .updateTable('payment_webhook_events')
      .set({ processed_at: sql<Date>`now()`, error })
      .where('id', '=', eventId)
      .execute(),
  );
}

/**
 * Webhooks that never came, and QR codes nobody paid: asks the gateway about every payment
 * still waiting after half a minute, and closes those past their time.
 */
export async function checkGatewayPayments(deps: Deps, olderThan = '30 seconds') {
  const { rows } = await sql<{ payment_id: string; restaurant_id: string }>`
    select * from app.gateway_payments_to_check(${olderThan}::interval)`.execute(deps.db);
  let changed = 0;
  for (const row of rows) {
    try {
      if (await withTenant(deps.db, row.restaurant_id, (tx) => checkAs(tx, deps, row.payment_id))) changed++;
    } catch (error) {
      console.error(JSON.stringify({ job: 'gateway-check', payment: row.payment_id, error: (error as Error).message }));
    }
  }
  return { checked: rows.length, changed };
}
