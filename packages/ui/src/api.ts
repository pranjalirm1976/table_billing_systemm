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
    return Object.fromEntries(list.map((f) => [f.field, f.message]));
  }
}

export const apiUrl = (path: string) => `${BASE}${path}`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends a request and, when the answer gets lost on the way, sends it again with the same
 * key. The server recognises the key, so a retry never does anything twice. Sign-in
 * requests carry no key and are therefore not repeated.
 */
async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const repeatable = method !== 'POST' || !/^\/(auth\/(?!logout)|platform|device)/.test(path);
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method === 'POST') headers['Idempotency-Key'] = crypto.randomUUID();

  for (let attempt = 1; ; attempt++) {
    const again = repeatable && attempt < 3;
    let response: Response;
    try {
      response = await fetch(apiUrl(path), {
        method,
        headers,
        credentials: 'include',
        signal: AbortSignal.timeout(15_000),
        body: body === undefined ? undefined : JSON.stringify(body),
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
  delete: (path: string) => send<void>('DELETE', path),
};
