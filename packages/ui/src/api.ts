import type { ApiError } from '@pos/contracts';

const BASE = `${import.meta.env.VITE_API_URL ?? ''}/v1`;

export class RequestError extends Error {
  status: number;
  code: string;
  details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
  /** Messages for single form fields, by field name. */
  get fields(): Record<string, string> {
    const list = (this.details as { fields?: { field: string; message: string }[] } | undefined)?.fields ?? [];
    return Object.fromEntries(
      list.flatMap((f) => [
        [f.field, f.message],
        [f.field.split('.').at(-1), f.message],
      ]),
    );
  }
}

export const apiUrl = (path: string) => `${BASE}${path}`;

/** A random UUID. The browser's own function is missing on plain http, like a phone testing over Wi-Fi. */
export const newKey = (): string =>
  crypto.randomUUID?.() ??
  '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) =>
    (Number(c) ^ ((crypto.getRandomValues(new Uint8Array(1))[0] ?? 0) & (15 >> (Number(c) / 4)))).toString(16),
  );

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends a request and, when the answer gets lost on the way, sends it again with the same
 * key. The server recognises the key, so a retry never does anything twice. Sign-in
 * requests carry no key and are therefore not repeated.
 */
async function send<T>(method: string, path: string, body?: unknown, timeout = 15_000): Promise<T> {
  const repeatable = method !== 'POST' || !/^\/(auth\/(?!logout)|platform|device)/.test(path);
  const headers: Record<string, string> = {};
  const file = body instanceof Blob ? body : null;
  if (body !== undefined) headers['Content-Type'] = file ? file.type : 'application/json';
  // Guest orders carry their own key. Without this header, the browser of a guest can open the
  // menu without asking the server for permission first, which saves time on mobile data.
  if (method === 'POST' && !path.startsWith('/public/')) headers['Idempotency-Key'] = newKey();

  for (let attempt = 1; ; attempt++) {
    const again = repeatable && attempt < 3;
    let response: Response;
    const abort = new AbortController(); // AbortSignal.timeout is missing on iPhones before iOS 16
    setTimeout(() => abort.abort(), timeout);
    try {
      response = await fetch(apiUrl(path), {
        method,
        headers,
        credentials: 'include',
        signal: abort.signal,
        body: file ?? (body === undefined ? undefined : JSON.stringify(body)),
      });
    } catch {
      if (!again) throw new RequestError(0, 'OFFLINE', 'No connection. Check the internet and try again.');
      await pause(400 * attempt);
      continue;
    }
    if (response.status >= 502 && again) {
      await pause(400 * attempt);
      continue;
    }
    if (response.status === 204) return undefined as T;
    const json = await response.json().catch(() => null);
    if (response.ok) return json as T;
    const error = (json as ApiError | null)?.error;
    throw new RequestError(
      response.status,
      error?.code ?? 'SERVER_ERROR',
      error?.message ?? 'Something went wrong on our side. Try again.',
      error?.details,
    );
  }
}

export const api = {
  get: <T>(path: string) => send<T>('GET', path),
  post: <T = unknown>(path: string, body?: unknown) => send<T>('POST', path, body),
  put: <T = unknown>(path: string, body: unknown) => send<T>('PUT', path, body),
  patch: <T = unknown>(path: string, body: unknown) => send<T>('PATCH', path, body),
  upload: <T>(path: string, file: Blob) => send<T>('POST', path, file, 60_000),
  delete: (path: string) => send<void>('DELETE', path),
};
