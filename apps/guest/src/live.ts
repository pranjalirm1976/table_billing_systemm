import type { GuestHome, GuestMenu, GuestVisit } from '@pos/contracts';
import { api, apiUrl, RequestError } from '@pos/ui';
import { useCallback, useEffect, useRef, useState } from 'react';

const isOver = (error: unknown) => error instanceof RequestError && error.code === 'SCAN_AGAIN';

/** The menu and this table's orders, kept up to date while the page is visible. */
export function useHome(token: string) {
  const [home, setHome] = useState<GuestHome | null>(null);
  const [error, setError] = useState<unknown>(null);
  const started = useRef(false);

  const join = useCallback(async () => {
    setError(null);
    try {
      const joined = await api.post<GuestHome>(`/public/qr/${token}/join`);
      document.title = joined.restaurant;
      setHome(joined);
    } catch (caught) {
      setError(caught);
    }
  }, [token]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void join();
  }, [join]);

  const setVisit = useCallback((visit: GuestVisit) => setHome((h) => h && { ...h, visit }), []);
  const refreshVisit = useCallback(async () => {
    try {
      setVisit(await api.get<GuestVisit>('/public/session'));
    } catch (caught) {
      // The cookie ended after some hours, or the code was replaced. Joining again tells which.
      if (isOver(caught)) await join();
      // Otherwise the connection is gone for a moment. The page stays as it is.
    }
  }, [setVisit, join]);
  const refreshAll = useCallback(async () => {
    const menu = await api.get<GuestMenu>('/public/menu').catch(() => null);
    if (menu) setHome((h) => h && { ...h, menu });
    await refreshVisit();
  }, [refreshVisit]);

  const loaded = Boolean(home);
  const active = home?.visit.status === 'open' || home?.visit.status === 'billing';
  const closed = home?.visit.status === 'closed';
  const waiting = home?.visit.orders.some((o) => o.status === 'pending_approval') ?? false;

  // A menu on a table is open for an hour. It asks rarely, and not at all in a pocket.
  useEffect(() => {
    if (!loaded || closed) return;
    const visible = () => document.visibilityState === 'visible';
    const onShow = () => visible() && void refreshAll();
    const all = setInterval(onShow, 60_000);
    const own = waiting ? setInterval(() => visible() && void refreshVisit(), 15_000) : undefined;
    document.addEventListener('visibilitychange', onShow);
    addEventListener('online', onShow);
    return () => {
      clearInterval(all);
      clearInterval(own);
      document.removeEventListener('visibilitychange', onShow);
      removeEventListener('online', onShow);
    };
  }, [loaded, closed, waiting, refreshAll, refreshVisit]);

  // "Accepted" should appear at once. If the stream fails, the timers above still bring it.
  useEffect(() => {
    if (!active) return;
    let source: EventSource | null = null;
    const follow = () => {
      source?.close();
      source = null;
      if (document.visibilityState !== 'visible') return;
      source = new EventSource(apiUrl('/public/events'), { withCredentials: true });
      // "hello" too: whatever changed before the stream started, or while it was away, is
      // shown. After joining tables the server ends the stream, and this reconnects to the new visit.
      for (const name of ['hello', 'change', 'reset']) source.addEventListener(name, () => void refreshVisit());
    };
    follow();
    document.addEventListener('visibilitychange', follow);
    return () => {
      source?.close();
      document.removeEventListener('visibilitychange', follow);
    };
  }, [active, refreshVisit]);

  return { home, error: home ? null : error, reload: home ? refreshAll : join, setVisit };
}
