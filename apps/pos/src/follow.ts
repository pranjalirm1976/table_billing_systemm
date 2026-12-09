// The live stream, without React: the randomised test drives exactly this code.
import type { BranchEvent } from '@pos/contracts';
import type { QueryClient } from '@tanstack/react-query';

/** Which loaded data an event makes out of date. Loading it twice is harmless. The owner's
 * dashboard follows money, orders and calls; reports load when asked and are not followed. */
export const AFFECTED: Record<string, string[]> = {
  'settings.changed': ['me', 'tax-registrations', 'qr', 'kitchen'],
  'menu.changed': ['menu'],
  'menu.availability_changed': ['menu', 'kitchen'],
  'stations.changed': ['stations', 'menu', 'kitchen', 'printers'],
  'tables.changed': ['floor', 'qr'],
  'table.status_changed': ['floor'],
  'session.opened': ['floor', 'dashboard'],
  // Joined and moved tables change the table names on orders too.
  'session.changed': ['floor', 'orders', 'visit', 'history', 'kitchen', 'bills', 'bill-preview'],
  'session.moved': ['floor', 'orders', 'visit', 'history', 'kitchen', 'bills', 'bill-preview'],
  'session.merged': ['floor', 'orders', 'visit', 'history', 'kitchen', 'bills', 'bill-preview'],
  'session.closed': ['floor', 'orders', 'visit', 'bills', 'bill-preview', 'dashboard'],
  'order.placed': ['orders', 'floor', 'visit', 'dashboard'],
  'order.confirmed': [
    'orders',
    'floor',
    'visit',
    'history',
    'popular',
    'kitchen',
    'printers',
    'bills',
    'bill-preview',
    'dashboard',
  ],
  'order.rejected': ['orders', 'floor', 'visit', 'history', 'dashboard'],
  'order.item_cancelled': [
    'orders',
    'floor',
    'visit',
    'history',
    'kitchen',
    'printers',
    'bills',
    'bill-preview',
    'dashboard',
  ],
  'service.requested': ['orders', 'floor', 'dashboard'],
  'service.resolved': ['orders', 'floor', 'dashboard'],
  'guest.moved': [], // only for guests' phones
  'device.enrolled': ['devices', 'printers'],
  'device.removed': ['devices', 'me', 'printers'],
  // The kitchen's taps: the kitchen screen, the ready list and the dishes of a table.
  'ticket.changed': ['kitchen', 'orders', 'visit'],
  'printing.changed': ['printers'],
  // Money: the table's bills, the floor (a paid table frees itself) and the drawer.
  'bill.issued': ['bills', 'bill-preview', 'floor', 'visit', 'dashboard'],
  'bill.voided': ['bills', 'bill-preview', 'floor', 'visit', 'dashboard'],
  'payment.recorded': ['bills', 'floor', 'shift', 'dashboard'],
  'bill.credited': ['bills', 'floor', 'shift', 'dashboard'],
  'shift.changed': ['shift', 'shifts', 'dashboard'],
  'printing.failed': ['printers', 'dashboard'],
};

/** The part of a browser's EventSource that is used here. */
export type EventSourceLike = {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: { data: string }) => void): void;
  close(): void;
};
const CLOSED = 2;

type Timing = { silenceMs: number; retryMs: () => number; affected?: Record<string, string[]> };
const BROWSER: Timing = {
  silenceMs: 45_000, // the server says something every 20 seconds
  // Spread out, so that a whole city does not return in the same second.
  retryMs: () => 1_000 + Math.random() * 4_000,
};

/**
 * Keeps the loaded data of `client` up to date from a branch's event stream, and reports
 * whether it really is. Returns the function that stops it.
 */
export function follow(
  client: QueryClient,
  open: () => EventSourceLike,
  setLive: (live: boolean) => void,
  timing: Timing = BROWSER,
): () => void {
  let source: EventSourceLike;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let lastSeq: number | null = null;
  let stopped = false;

  const heard = () => {
    setLive(true);
    clearTimeout(silence);
    silence = setTimeout(restart, timing.silenceMs);
  };
  const restart = () => {
    setLive(false);
    source.close();
    clearTimeout(silence);
    clearTimeout(retry);
    if (!stopped) retry = setTimeout(connect, timing.retryMs());
  };
  const connect = () => {
    source = open();
    source.addEventListener('hello', (event) => {
      const { seq } = JSON.parse(event.data);
      // A new connection starts at "now". Whatever was loaded before it, even a moment
      // before the first one, may be older than that.
      if (seq !== lastSeq) void client.invalidateQueries();
      lastSeq = seq;
      heard();
    });
    source.addEventListener('ping', heard);
    source.addEventListener('reset', (event) => {
      lastSeq = JSON.parse(event.data).seq;
      void client.invalidateQueries();
      heard();
    });
    source.addEventListener('change', (event) => {
      const change: BranchEvent = JSON.parse(event.data);
      if (lastSeq !== null && change.seq <= lastSeq) return;
      lastSeq = change.seq;
      refresh(client, timing.affected ?? AFFECTED, change.type);
      heard();
    });
    source.addEventListener('error', () => {
      setLive(false);
      // The browser reconnects by itself, unless the server refused us.
      if (source.readyState === CLOSED) {
        void client.invalidateQueries({ queryKey: ['me'] });
        restart();
      }
    });
  };
  connect();
  return () => {
    stopped = true;
    source.close();
    clearTimeout(silence);
    clearTimeout(retry);
  };
}

function refresh(client: QueryClient, affected: Record<string, string[]>, type: string) {
  const keys = affected[type];
  if (!keys) return void client.invalidateQueries();
  for (const key of keys) void client.invalidateQueries({ queryKey: [key] });
}
