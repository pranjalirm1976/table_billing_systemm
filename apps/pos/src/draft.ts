// What a waiter has picked for a table but not sent yet. Kept on the device, because a
// phone locks itself after two minutes and the waiter must not have to start again.
import { newKey } from '@pos/ui';
import { useCallback, useEffect, useState } from 'react';

export type DraftLine = {
  key: string;
  variant_id: string;
  option_ids: string[];
  quantity: number;
  instructions: string | null;
};
export type Draft = { lines: DraftLine[]; guest_count: number | null };

const EMPTY: Draft = { lines: [], guest_count: null };
const keyOf = (tableId: string) => `draft:${tableId}`;
const event = 'pos-draft';

export function readDraft(tableId: string): Draft {
  try {
    const saved = JSON.parse(localStorage.getItem(keyOf(tableId)) ?? 'null') as Draft | null;
    return saved?.lines ? saved : EMPTY;
  } catch {
    return EMPTY;
  }
}

export function saveDraft(tableId: string, draft: Draft) {
  if (draft.lines.length) localStorage.setItem(keyOf(tableId), JSON.stringify(draft));
  else localStorage.removeItem(keyOf(tableId));
  dispatchEvent(new Event(event));
}

/** Tables that have dishes waiting to be sent from this device. */
export function draftTables(): Set<string> {
  const ids = new Set<string>();
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith('draft:')) ids.add(key.slice(6));
  }
  return ids;
}

export function useDraftTables() {
  const [ids, setIds] = useState(draftTables);
  useEffect(() => {
    const load = () => setIds(draftTables());
    addEventListener(event, load);
    addEventListener('storage', load);
    return () => {
      removeEventListener(event, load);
      removeEventListener('storage', load);
    };
  }, []);
  return ids;
}

const same = (a: Omit<DraftLine, 'key' | 'quantity'>, b: Omit<DraftLine, 'key' | 'quantity'>) =>
  a.variant_id === b.variant_id &&
  !a.instructions &&
  !b.instructions &&
  [...a.option_ids].sort().join() === [...b.option_ids].sort().join();

export function useDraft(tableId: string) {
  const [draft, setDraft] = useState(() => readDraft(tableId));
  useEffect(() => {
    setDraft(readDraft(tableId));
    const load = () => setDraft(readDraft(tableId));
    addEventListener(event, load);
    addEventListener('storage', load);
    return () => {
      removeEventListener(event, load);
      removeEventListener('storage', load);
    };
  }, [tableId]);

  const save = useCallback((next: Draft) => saveDraft(tableId, next), [tableId]);
  const add = (choice: { variant_id: string; option_ids: string[] }, quantity = 1) => {
    const current = readDraft(tableId);
    const line = { ...choice, instructions: null };
    const found = current.lines.find((l) => same(l, line));
    const lines = found
      ? current.lines.map((l) => (l === found ? { ...l, quantity: Math.min(99, l.quantity + quantity) } : l))
      : [...current.lines, { ...line, key: newKey(), quantity }];
    save({ ...current, lines });
  };
  const update = (key: string, change: Partial<DraftLine>) => {
    const current = readDraft(tableId);
    const lines = current.lines.map((l) => (l.key === key ? { ...l, ...change } : l)).filter((l) => l.quantity > 0);
    save({ ...current, lines });
  };
  return {
    draft,
    add,
    update,
    setGuests: (guest_count: number | null) => save({ ...readDraft(tableId), guest_count }),
    clear: () => save(EMPTY),
  };
}
