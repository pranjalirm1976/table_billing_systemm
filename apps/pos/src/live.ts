import { api, apiUrl } from '@pos/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { follow } from './follow.ts';

/** Keeps the screen up to date and reports whether it really is. */
export function useLive(branchId: string | undefined): boolean {
  const client = useQueryClient();
  const [live, setLive] = useState(false);
  useEffect(() => {
    if (!branchId) return;
    const open = () => new EventSource(apiUrl(`/branches/${branchId}/events`), { withCredentials: true });
    return follow(client, open, setLive);
  }, [branchId, client]);
  return live;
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
