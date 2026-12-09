// What keeps the till usable when the connection drops: the last screens are kept on the
// device, and the app itself comes from a small service worker.
import { dehydrate, hydrate, type QueryClient } from '@tanstack/react-query';
import { store } from './store.ts';

/** Enough to take an order: who is signed in, the menu and the floor. */
const KEPT = new Set(['me', 'menu', 'floor', 'visit', 'popular', 'approvers', 'orders', 'history']);

export async function restoreScreens(client: QueryClient) {
  try {
    const saved = await store.get('cache', 'screens');
    if (saved) hydrate(client, saved);
  } catch {
    // Private windows may refuse storage. The app then simply needs the connection.
  }
}

export function keepScreens(client: QueryClient) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return client.getQueryCache().subscribe(() => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const state = dehydrate(client, {
        shouldDehydrateQuery: (q) =>
          q.state.status === 'success' && q.state.data != null && KEPT.has(String(q.queryKey[0])),
      });
      // Nobody signed in: nothing of the last person stays.
      if (!state.queries.some((q) => q.queryKey[0] === 'me')) return void forgetScreens();
      store.put('cache', state, 'screens').catch(() => {});
    }, 1_000);
  });
}

/** On lock and logout. The outbox and the drafts stay: they belong to the restaurant. */
export const forgetScreens = () => store.clear('cache').catch(() => {});

export function startOffline() {
  // Asks the browser not to clear the outbox when space runs low.
  void navigator.storage?.persist?.().catch(() => {});
  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}
