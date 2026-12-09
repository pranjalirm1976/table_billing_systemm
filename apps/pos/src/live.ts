import type { BranchEvent } from '@pos/contracts';
import { api, apiUrl } from '@pos/ui';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

/** Which loaded data an event makes out of date. Loading it twice is harmless. */
const AFFECTED: Record<string, string[]> = {
  'settings.changed': ['me', 'tax-registrations', 'qr'],
  'menu.changed': ['menu'],
  'menu.availability_changed': ['menu'],
  'stations.changed': ['stations', 'menu'],
  'tables.changed': ['floor', 'qr'],
  'table.status_changed': ['floor'],
  'session.opened': ['floor'],
  'session.changed': ['floor'],
  'session.closed': ['floor', 'orders'],
  'order.placed': ['orders', 'floor', 'visit'],
  'order.confirmed': ['orders', 'floor', 'visit'],
  'order.rejected': ['orders', 'floor', 'visit'],
  'service.requested': ['orders', 'floor'],
  'service.resolved': ['orders', 'floor'],
  'device.enrolled': ['devices'],
  'device.removed': ['devices', 'me'],
};

const SILENCE_MS = 45_000; // the server says something every 20 seconds

/** Keeps the screen up to date and reports whether it really is. */
export function useLive(branchId: string | undefined): boolean {
  const client = useQueryClient();
  const [live, setLive] = useState(false);

  useEffect(() => {
    if (!branchId) return;
    let source: EventSource;
    let silence: ReturnType<typeof setTimeout>;
    let retry: ReturnType<typeof setTimeout>;
    let lastSeq: number | null = null;

    const heard = () => {
      setLive(true);
      clearTimeout(silence);
      silence = setTimeout(restart, SILENCE_MS);
    };
    const restart = () => {
      setLive(false);
      source.close();
      clearTimeout(silence);
      clearTimeout(retry);
      // Spread out, so that a whole city does not return in the same second.
      retry = setTimeout(open, 1_000 + Math.random() * 4_000);
    };
    const open = () => {
      source = new EventSource(apiUrl(`/branches/${branchId}/events`), { withCredentials: true });
      source.addEventListener('hello', (event) => {
        const { seq } = JSON.parse(event.data);
        // A new connection starts at "now", so anything may have changed in between.
        if (lastSeq !== null && seq !== lastSeq) void client.invalidateQueries();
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
        refresh(client, change.type);
        heard();
      });
      source.onerror = () => {
        setLive(false);
        // The browser reconnects by itself, unless the server refused us.
        if (source.readyState === EventSource.CLOSED) {
          void client.invalidateQueries({ queryKey: ['me'] });
          restart();
        }
      };
    };
    open();
    return () => {
      source.close();
      clearTimeout(silence);
      clearTimeout(retry);
    };
  }, [branchId, client]);

  return live;
}

function refresh(client: QueryClient, type: string) {
  const keys = AFFECTED[type];
  if (!keys) return void client.invalidateQueries();
  for (const key of keys) void client.invalidateQueries({ queryKey: [key] });
}

/**
 * Tells the server that this device is switched on and connected. The answer is how many
 * orders and calls wait, which a locked till also has to know.
 */
export function useHeartbeat(enrolled: boolean, seconds = 20): number {
  const [waiting, setWaiting] = useState(0);
  useEffect(() => {
    if (!enrolled) return;
    const beat = () =>
      void api
        .post<{ waiting: number }>('/device/heartbeat')
        .then((answer) => setWaiting(answer.waiting))
        .catch(() => {});
    beat();
    const timer = setInterval(beat, seconds * 1000);
    return () => clearInterval(timer);
  }, [enrolled, seconds]);
  return waiting;
}

/** Calls `lock` after two minutes without a touch, click or key. */
export function useIdleLock(active: boolean, lock: () => void) {
  useEffect(() => {
    if (!active) return;
    let timer = setTimeout(lock, 120_000);
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(lock, 120_000);
    };
    window.addEventListener('pointerdown', reset);
    window.addEventListener('keydown', reset);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerdown', reset);
      window.removeEventListener('keydown', reset);
    };
  }, [active, lock]);
}
