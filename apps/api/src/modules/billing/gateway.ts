// A payment gateway, as the rest of the code sees it: make a single-use UPI QR for an exact
// amount, ask which payments arrived on it, close it, and check that a webhook is genuine.
// Webhooks only say "look now"; what counts is what the gateway answers when asked.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export type GatewayAccount = {
  id: string;
  key_id: string;
  secret: string;
  webhook_secret: string;
  webhook_path_token: string;
};

export type GatewayPayment = { id: string; amount_paise: number; captured: boolean };

export interface Gateway {
  createQr(
    account: GatewayAccount,
    qr: { amount_paise: number; reference: string; description: string; close_by: Date },
  ): Promise<{ id: string; upi: string }>;
  closeQr(account: GatewayAccount, qrId: string): Promise<void>;
  paymentsOf(account: GatewayAccount, qrId: string): Promise<GatewayPayment[]>;
  /** The signature over the exact bytes received, compared in constant time. */
  genuine(webhookSecret: string, body: Buffer, headers: Record<string, string | string[] | undefined>): boolean;
  /** Which event this is and which QR it is about. Nothing in it is trusted beyond that. */
  readEvent(payload: unknown): { event_id: string; type: string; qr_id: string | null } | null;
}

export type Gateways = Partial<Record<string, Gateway>>;

/** How long a QR may be paid. One gateway's documents disagree with another page; keep it short. */
export const QR_MINUTES = 10;

// ── Secrets at rest ─────────────────────────────────────────────────────────
// Gateway keys are encrypted with a key that lives in the host's secret store, never in the
// database. A copy of the database alone cannot take money out of anyone's account.

export function seal(key: string, plain: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function unseal(key: string, sealed: Buffer): string {
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64'), sealed.subarray(0, 12));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8');
}

const hmac = (secret: string, body: Buffer) => createHmac('sha256', secret).update(body).digest('hex');

function sameHex(given: string | string[] | undefined, expected: string) {
  if (typeof given !== 'string' || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

// ── A gateway for tests and demonstrations ──────────────────────────────────
// Behaves like the real one in the ways that matter here: signed webhooks over the raw
// body, single-use QR codes that can be closed, and payments that are looked up by QR.
// It also does what real guests do: pay late, pay twice, pay the wrong amount.

type FakeQr = {
  id: string;
  account: GatewayAccount;
  amount_paise: number;
  reference: string;
  closed: boolean;
  payments: GatewayPayment[];
};

export function fakeGateway() {
  const qrs = new Map<string, FakeQr>();
  const find = (account: GatewayAccount, qrId: string) => {
    const qr = qrs.get(qrId);
    if (!qr || qr.account.key_id !== account.key_id) throw new Error('No such QR for this account');
    return qr;
  };
  const gateway: Gateway & {
    qrs: Map<string, FakeQr>;
    pay(qrId: string, amount?: number): { body: Buffer; headers: Record<string, string>; path: string };
    webhook(qrId: string, eventId?: string): { body: Buffer; headers: Record<string, string>; path: string };
  } = {
    qrs,
    async createQr(account, qr) {
      const id = `qr_fake_${randomUUID().replaceAll('-', '').slice(0, 14)}`;
      qrs.set(id, { id, account, amount_paise: qr.amount_paise, reference: qr.reference, closed: false, payments: [] });
      const am = (qr.amount_paise / 100).toFixed(2);
      return { id, upi: `upi://pay?pa=fake.gateway@test&pn=Test%20gateway&am=${am}&cu=INR&tr=${id}` };
    },
    async closeQr(account, qrId) {
      find(account, qrId).closed = true;
    },
    async paymentsOf(account, qrId) {
      return find(account, qrId).payments.map((p) => ({ ...p }));
    },
    genuine(webhookSecret, body, headers) {
      return sameHex(headers['x-fake-signature'], hmac(webhookSecret, body));
    },
    readEvent(payload) {
      const event = payload as { id?: unknown; event?: unknown; qr_id?: unknown };
      if (typeof event?.id !== 'string' || typeof event.event !== 'string') return null;
      return { event_id: event.id, type: event.event, qr_id: typeof event.qr_id === 'string' ? event.qr_id : null };
    },
    /** A guest pays; returns the webhook the gateway would send, ready to post. */
    pay(qrId, amount) {
      const qr = qrs.get(qrId);
      if (!qr) throw new Error('No such QR');
      if (qr.closed) throw new Error('This QR is closed');
      qr.payments.push({
        id: `pay_fake_${randomUUID().slice(0, 8)}`,
        amount_paise: amount ?? qr.amount_paise,
        captured: true,
      });
      return gateway.webhook(qrId);
    },
    webhook(qrId, eventId = `evt_${randomUUID()}`) {
      const qr = qrs.get(qrId);
      if (!qr) throw new Error('No such QR');
      const body = Buffer.from(JSON.stringify({ id: eventId, event: 'qr_code.credited', qr_id: qrId }));
      return {
        body,
        headers: { 'content-type': 'application/json', 'x-fake-signature': hmac(qr.account.webhook_secret, body) },
        path: `/v1/webhooks/payments/${qr.account.webhook_path_token}`,
      };
    },
  };
  return gateway;
}
export type FakeGateway = ReturnType<typeof fakeGateway>;
