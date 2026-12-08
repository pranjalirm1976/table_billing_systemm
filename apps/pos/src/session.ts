import type { Me, Permission } from '@pos/contracts';
import { api, RequestError } from '@pos/ui';
import { createContext, useContext } from 'react';

export const MeContext = createContext<Me | null>(null);

export function useMe(): Me {
  const me = useContext(MeContext);
  if (!me) throw new Error('Only for screens behind the login');
  return me;
}

/** Hides what the server would refuse. The server decides; this only keeps screens clean. */
export function useCan() {
  const { permissions } = useMe();
  return (permission: Permission) => permissions.includes(permission);
}

const LEAVING = 'leaving';

/**
 * Ends the session. Without a connection the server cannot be told yet, so this device
 * remembers it and `finishLeaving` runs before anything is shown again.
 */
export async function leave() {
  localStorage.setItem(LEAVING, '1');
  await finishLeaving().catch(() => {});
}

export async function finishLeaving() {
  if (!localStorage.getItem(LEAVING)) return;
  try {
    await api.post('/auth/logout');
  } catch (error) {
    if (!(error instanceof RequestError && error.status === 401)) throw error;
  }
  localStorage.removeItem(LEAVING);
}
