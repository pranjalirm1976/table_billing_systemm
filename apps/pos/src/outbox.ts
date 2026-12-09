// Orders are saved on this device first and sent from here. When the Wi-Fi drops for a
// moment, nothing is lost: they go out as soon as the connection is back, in order.
import type { WaiterOrderResult } from '@pos/contracts';
import { api, RequestError } from '@pos/ui';
import type { QueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { DraftLine } from './draft.ts';
import { readDraft, saveDraft } from './draft.ts';
import { store } from './store.ts';

export type Outgoing = {
  /** Also the order's client_request_id: sending twice makes one order. */
  id: string;
  table_id: string;
  table_label: string;
  session_id: string | null;
  guest_count: number | null;
  lines: DraftLine[];
  /** This device's clock. Only differences are used, so a wrong clock does no harm. */
  taken_at: number;
  taken_by: string;
  /** 'sending': the first try, right after it was saved. */
  state: 'sending' | 'waiting' | 'refused';
  problem: string | null;
};

const changed = new EventTarget();
const announce = () => changed.dispatchEvent(new Event('change'));

export const outbox = {
  list: async () => (await store.all<Outgoing>('outbox')).sort((a, b) => a.taken_at - b.taken_at),
  async add(entry: Outgoing) {
    await store.put('outbox', entry);
    announce();
  },
  async remove(id: string) {
    await store.delete('outbox', id);
    announce();
  },
  /** A refused order goes back to its table as a draft, so nothing has to be typed again. */
  async reopen(entry: Outgoing) {
    const current = readDraft(entry.table_id);
    saveDraft(entry.table_id, {
      lines: [...current.lines, ...entry.lines],
      guest_count: current.guest_count ?? entry.guest_count,
    });
    await outbox.remove(entry.id);
  },
};

/** Whether an answer means "never like this" rather than "not now". */
const isRefusal = (error: unknown) =>
  error instanceof RequestError && error.status >= 400 && error.status < 500 && ![401, 408, 429].includes(error.status);

/** Sends one order. Throws when it could not be sent at all. */
async function deliver(entry: Outgoing) {
  const taken_seconds_ago = Math.min(86_400, Math.max(0, Math.round((Date.now() - entry.taken_at) / 1000)));
  return api.post<WaiterOrderResult>('/orders', {
    client_request_id: entry.id,
    table_id: entry.table_id,
    session_id: entry.session_id,
    guest_count: entry.guest_count,
    items: entry.lines.map(({ variant_id, option_ids, quantity, instructions }) => ({
      variant_id,
      option_ids,
      quantity,
      instructions,
    })),
    taken_seconds_ago,
    taken_by: entry.taken_by,
  });
}

export type SendResult = { sent: true } | { sent: false; queued: boolean; message: string };

/**
 * Saves first and empties the table's draft in the same step, then tries at once. The person
 * at the table learns right away what happened. A refused order becomes the draft again.
 */
export async function sendOrder(entry: Omit<Outgoing, 'state' | 'problem'>, client: QueryClient): Promise<SendResult> {
  await outbox.add({ ...entry, state: 'sending', problem: null });
  saveDraft(entry.table_id, { lines: [], guest_count: null });
  try {
    await withSender(() => deliver({ ...entry, state: 'sending', problem: null }));
  } catch (error) {
    if (isRefusal(error)) {
      await outbox.reopen({ ...entry, state: 'refused', problem: null });
      return { sent: false, queued: false, message: (error as RequestError).message };
    }
    await outbox.add({ ...entry, state: 'waiting', problem: null });
    void flush(client); // the queue keeps trying
    return { sent: false, queued: true, message: 'Saved on this device. It is sent when the connection is back.' };
  }
  await outbox.remove(entry.id);
  refreshAfterSend(client);
  return { sent: true };
}

const refreshAfterSend = (client: QueryClient) => {
  for (const key of ['floor', 'visit', 'history', 'orders']) void client.invalidateQueries({ queryKey: [key] });
};

let busy = false;
/** One sender at a time, also across tabs where the browser can tell. */
async function withSender<T>(work: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request('pos-outbox', work) as Promise<T>;
  return work();
}

/** Sends what waits, oldest first. Stops at the first one that cannot go yet. */
export async function flush(client: QueryClient) {
  if (busy) return;
  busy = true;
  try {
    for (const entry of await outbox.list()) {
      if (entry.state !== 'waiting') continue;
      try {
        await withSender(() => deliver(entry));
        await outbox.remove(entry.id);
        refreshAfterSend(client);
      } catch (error) {
        if (!isRefusal(error)) return; // offline or signed out: later
        await outbox.add({ ...entry, state: 'refused', problem: (error as RequestError).message });
      }
    }
  } finally {
    busy = false;
  }
}

/** Keeps sending in the background: at start, when online again, and every 10 seconds. */
export function useOutboxSender(client: QueryClient, live: boolean) {
  useEffect(() => {
    const tick = () => void flush(client);
    // A first try that was cut short when the page closed is an ordinary waiting order.
    void outbox
      .list()
      .then((all) =>
        Promise.all(all.filter((e) => e.state === 'sending').map((e) => outbox.add({ ...e, state: 'waiting' }))),
      )
      .then(tick, tick);
    const timer = setInterval(tick, 10_000);
    addEventListener('online', tick);
    return () => {
      clearInterval(timer);
      removeEventListener('online', tick);
    };
  }, [client]);
  useEffect(() => {
    if (live) void flush(client);
  }, [live, client]);
}

/** The orders this device still holds. */
export function useOutbox(): Outgoing[] {
  const [entries, setEntries] = useState<Outgoing[]>([]);
  useEffect(() => {
    const load = () => void outbox.list().then(setEntries, () => setEntries([]));
    load();
    changed.addEventListener('change', load);
    // Another tab of this app sent or saved something.
    const channel = 'BroadcastChannel' in window ? new BroadcastChannel('pos-outbox') : null;
    channel?.addEventListener('message', load);
    const forward = () => channel?.postMessage('change');
    changed.addEventListener('change', forward);
    return () => {
      changed.removeEventListener('change', load);
      changed.removeEventListener('change', forward);
      channel?.close();
    };
  }, []);
  // Closing the tab now would not lose them, but a person should know they are not sent yet.
  const waiting = entries.some((e) => e.state === 'waiting');
  useEffect(() => {
    if (!waiting) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [waiting]);
  return entries;
}
