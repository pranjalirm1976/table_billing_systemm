import type { GuestHome, GuestVisit } from '@pos/contracts';
import { Button, FoodMark, formatRupees, Notice, RequestError } from '@pos/ui';
import { useEffect, useRef, useState } from 'react';
import { type Cart, MAX_QUANTITY, type Priced } from './cart.ts';
import { Sheet, Stepper } from './parts.tsx';

export function CartBar({ cart, onOpen }: { cart: Cart; onOpen: () => void }) {
  return (
    <div className="fixed inset-x-0 bottom-0 z-20 border-t border-line bg-white px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <Button className="mx-auto flex w-full max-w-2xl items-center justify-between" onClick={onOpen}>
        <span className="tabular-nums">
          {cart.count} {cart.count === 1 ? 'dish' : 'dishes'}, {formatRupees(cart.total)}
        </span>
        <span>{cart.unknown ? 'Not sent yet' : 'View order'}</span>
      </Button>
    </div>
  );
}

export function CartSheet({
  home,
  cart,
  reload,
  onClose,
  onSent,
}: {
  home: GuestHome;
  cart: Cart;
  reload: () => Promise<void>;
  onClose: () => void;
  onSent: (visit: GuestVisit) => void;
}) {
  const [problem, setProblem] = useState<RequestError | null>(null);
  const repeat = problem?.code === 'POSSIBLE_REPEAT';

  const send = async () => {
    setProblem(null);
    try {
      onSent(await cart.send(repeat));
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
      // Prices, choices or the table have changed: show the truth before the guest tries again.
      if (error.status && error.code !== 'POSSIBLE_REPEAT') await reload();
      setProblem(error);
    }
  };

  let label = `Send order, ${formatRupees(cart.total)}`;
  if (cart.sending) label = 'Sending';
  else if (cart.unknown) label = 'Try again';
  else if (repeat) label = `Yes, send it again, ${formatRupees(cart.total)}`;

  return (
    <Sheet
      title="Your order"
      onClose={onClose}
      footer={() => (
        <div className="grid gap-3">
          {cart.unknown && !cart.sending ? (
            <Notice tone="late">
              No answer from the restaurant. Check your internet and try again. It will not be ordered twice.
            </Notice>
          ) : (
            problem && <Notice tone={repeat ? 'info' : 'late'}>{problem.message}</Notice>
          )}
          {home.tax_added && <p className="text-sm text-quiet">Taxes are added on the bill.</p>}
          <Button
            className="min-h-14 text-lg tabular-nums"
            disabled={cart.sending || !cart.ready.length || !home.visit.can_order}
            onClick={send}
          >
            {label}
          </Button>
        </div>
      )}
    >
      {cart.lines.length ? (
        <ul className="divide-y divide-line">
          {cart.lines.map((line) => (
            <CartLine key={line.id} line={line} cart={cart} onChange={() => setProblem(null)} />
          ))}
        </ul>
      ) : (
        <p className="pb-6 text-quiet">Nothing chosen yet.</p>
      )}
    </Sheet>
  );
}

function CartLine({ line, cart, onChange }: { line: Priced; cart: Cart; onChange: () => void }) {
  const [writing, setWriting] = useState(false);
  const note = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (writing) note.current?.focus();
  }, [writing]);
  const name = line.dish?.name ?? 'Dish';
  const locked = cart.sending || cart.unknown;
  const details = [line.size, ...line.options].filter(Boolean).join(', ');
  const update = (patch: Parameters<Cart['update']>[1]) => {
    onChange();
    cart.update(line.id, patch);
  };
  return (
    <li className="grid gap-1 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className={`flex items-start gap-2 font-medium ${line.problem ? 'text-quiet line-through' : ''}`}>
            {line.dish && (
              <span className="flex h-[1.5em] items-center">
                <FoodMark type={line.dish.food_type} />
              </span>
            )}
            {name}
          </p>
          {details && <p className="text-sm text-quiet">{details}</p>}
          {!line.problem && <p className="tabular-nums">{formatRupees(line.each * line.quantity)}</p>}
        </div>
        {line.problem ? (
          <Button look="link" onClick={() => update({ quantity: 0 })}>
            Remove
          </Button>
        ) : (
          <div className="w-28 shrink-0">
            <Stepper
              name={name}
              value={line.quantity}
              max={MAX_QUANTITY}
              disabled={locked}
              onChange={(quantity) => update({ quantity })}
            />
          </div>
        )}
      </div>
      {line.problem ? (
        <p className="text-late">{line.problem}</p>
      ) : writing || line.instructions ? (
        <input
          ref={note}
          aria-label={`Note for ${name}`}
          placeholder="Less spicy, no onion"
          value={line.instructions}
          maxLength={200}
          disabled={locked}
          onChange={(event) => update({ instructions: event.target.value })}
          className="min-h-12 rounded-base border border-line px-3"
        />
      ) : (
        <button
          type="button"
          disabled={locked}
          onClick={() => setWriting(true)}
          aria-label={`Add a note for ${name}`}
          className="-my-1 min-h-11 justify-self-start text-sm text-brand underline underline-offset-4"
        >
          Add a note
        </button>
      )}
    </li>
  );
}
