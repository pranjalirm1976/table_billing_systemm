// What the guest has chosen, kept on the phone until the restaurant has it.
import type { GuestDish, GuestMenu, GuestVisit } from '@pos/contracts';
import { api, newKey, RequestError } from '@pos/ui';
import { useState } from 'react';

export type Choice = { variant_id: string; option_ids: string[] };
export type Line = Choice & { id: string; quantity: number; instructions: string };
type Saved = {
  lines: Line[];
  /** Stays the same until the restaurant has the order, so sending again never doubles it. */
  key: string;
  /** The request left this phone and no answer came back. Nothing may change until one does. */
  unknown: boolean;
  savedAt: number;
};
export type Priced = Line & { dish: GuestDish | null; size: string; options: string[]; each: number; problem: string };

const KEEP_MS = 3 * 60 * 60 * 1000;
export const MAX_QUANTITY = 20;
const empty = (): Saved => ({ lines: [], key: newKey(), unknown: false, savedAt: Date.now() });

function load(name: string): Saved {
  try {
    const saved = JSON.parse(localStorage.getItem(name) ?? '') as Saved;
    if (Array.isArray(saved.lines) && saved.key && Date.now() - saved.savedAt < KEEP_MS) return saved;
  } catch {
    // Nothing saved, or the browser does not allow saving.
  }
  return empty();
}

const same = (a: Choice, b: Choice) =>
  a.variant_id === b.variant_id && [...a.option_ids].sort().join() === [...b.option_ids].sort().join();

/** Prices and availability always come from the menu as it is now. */
function price(line: Line, menu: GuestMenu): Priced {
  const dish = menu.categories.flatMap((c) => c.dishes).find((d) => d.variants.some((v) => v.id === line.variant_id));
  const variant = dish?.variants.find((v) => v.id === line.variant_id);
  if (!dish || !variant) {
    return { ...line, dish: null, size: '', options: [], each: 0, problem: 'No longer on the menu' };
  }
  const left = new Set(line.option_ids);
  let fits = true;
  const options = dish.choices.flatMap((group) => {
    const picked = group.options.filter((o) => left.delete(o.id));
    if (picked.length < group.min_select || picked.length > group.max_select) fits = false;
    return picked;
  });
  return {
    ...line,
    dish,
    size: dish.variants.length > 1 ? variant.name : '',
    options: options.map((o) => o.name),
    each: options.reduce((sum, o) => sum + o.price_paise, variant.price_paise),
    problem: !dish.available
      ? 'Not available now'
      : fits && !left.size
        ? ''
        : 'The choices changed. Please add it again.',
  };
}

export type Cart = ReturnType<typeof useCart>;

export function useCart(token: string, menu: GuestMenu | undefined) {
  const name = `cart:${token}`;
  const [saved, setSaved] = useState(() => load(name));
  const [sending, setSending] = useState(false);

  const save = (next: Saved) => {
    setSaved(next);
    try {
      localStorage.setItem(name, JSON.stringify(next));
    } catch {
      // A private window without storage: the cart lives as long as the page.
    }
  };
  const change = (lines: Line[]) => {
    if (!saved.unknown && !sending) save({ ...saved, lines, savedAt: Date.now() });
  };

  const lines = menu ? saved.lines.map((line) => price(line, menu)) : [];
  const ready = lines.filter((line) => !line.problem);
  const total = ready.reduce((sum, line) => sum + line.quantity * line.each, 0);

  return {
    lines,
    ready,
    total,
    count: ready.reduce((sum, line) => sum + line.quantity, 0),
    sending,
    unknown: saved.unknown,
    countOf: (dish: GuestDish) =>
      saved.lines.reduce((n, l) => n + (dish.variants.some((v) => v.id === l.variant_id) ? l.quantity : 0), 0),
    add(choice: Choice, quantity = 1) {
      const known = saved.lines.find((line) => same(line, choice) && !line.instructions);
      if (!known) return change([...saved.lines, { ...choice, id: newKey(), quantity, instructions: '' }]);
      change(
        saved.lines.map((line) =>
          line === known ? { ...line, quantity: Math.min(MAX_QUANTITY, line.quantity + quantity) } : line,
        ),
      );
    },
    /** A quantity of 0 removes the line. */
    update(id: string, patch: Partial<Pick<Line, 'quantity' | 'instructions'>>) {
      change(saved.lines.map((l) => (l.id === id ? { ...l, ...patch } : l)).filter((l) => l.quantity > 0));
    },
    clear: () => save(empty()),
    async send(confirm_repeat: boolean): Promise<GuestVisit> {
      setSending(true);
      const sent = { ...saved, unknown: true };
      save(sent); // before the request, so that closing the page in between is safe too
      try {
        const { visit } = await api.post<{ visit: GuestVisit }>('/public/orders', {
          client_request_id: sent.key,
          expected_total_paise: total,
          confirm_repeat,
          items: ready.map(({ variant_id, option_ids, quantity, instructions }) => ({
            variant_id,
            option_ids,
            quantity,
            instructions,
          })),
        });
        save(empty());
        return visit;
      } catch (error) {
        const arrived = error instanceof RequestError && error.code === 'IDEMPOTENCY_KEY_REUSED';
        if (arrived) save(empty());
        else if (isAnswer(error)) save({ ...sent, unknown: false });
        throw error;
      } finally {
        setSending(false);
      }
    },
  };
}

/** The server looked at the order and said no. Anything else leaves open whether it arrived. */
const isAnswer = (error: unknown) =>
  (error instanceof RequestError && [400, 401, 403, 409, 422].includes(error.status)) || isLimit(error);
const isLimit = (error: unknown) => error instanceof RequestError && error.code === 'TOO_MANY_ORDERS';
