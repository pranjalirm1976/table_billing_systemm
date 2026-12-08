// What a person does outside our software: read email and use an authenticator app.
import { createHmac } from 'node:crypto';

const mailbox = process.env.MAILPIT_URL ?? 'http://127.0.0.1:54324';

/** The 6 digits from the newest email to this address that is not in `seen`. */
export async function codeFor(email: string, seen = new Set<string>()): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const response = await fetch(`${mailbox}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`);
    const { messages } = (await response.json()) as { messages: { ID: string }[] };
    const message = messages.find((m) => !seen.has(m.ID));
    if (message) {
      seen.add(message.ID);
      const { HTML } = (await (await fetch(`${mailbox}/api/v1/message/${message.ID}`)).json()) as { HTML: string };
      return HTML.match(/<strong>(\d{6})<\/strong>/)?.[1] ?? '';
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`No email arrived for ${email}`);
}

/** What an authenticator app shows (RFC 6238). */
export function totp(secret: string, at = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret.replace(/=+$/, '')].map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('');
  const bytes = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => Number.parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = createHmac('sha1', bytes).update(counter).digest();
  const offset = (digest.at(-1) ?? 0) & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
