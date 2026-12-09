// Taking dishes back, moving a party, joining tables. Each names what it does.
import type { Floor, FloorTable, StaffOrder } from '@pos/contracts';
import { api, Button, Dialog, formatRupees, Notice, RequestError } from '@pos/ui';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useApprovers, useRefresh } from './data.ts';
import { Quantity } from './quantity.tsx';

const REASONS = ['Guest changed their mind', 'Ordered by mistake', 'Took too long', 'The dish has run out'];

/** One dish, or with `itemId` null the whole order. Asks for a manager's PIN only when the server does. */
export function CancelDialog({
  order,
  itemId,
  onClose,
}: {
  order: StaffOrder;
  itemId: string | null;
  onClose: () => void;
}) {
  const item = order.items.find((i) => i.id === itemId);
  const refresh = useRefresh('visit', 'floor', 'orders', 'history');
  const [quantity, setQuantity] = useState(item?.quantity ?? 1);
  const [reason, setReason] = useState('');
  const [other, setOther] = useState('');
  const [needsManager, setNeedsManager] = useState(false);
  const [approverId, setApproverId] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const approvers = useApprovers(needsManager);
  const why = reason === 'other' ? other.trim() : reason;
  const what = item ? `${quantity} × ${item.name}` : `order ${order.order_no}`;

  const submit = async () => {
    if (!why || busy) return;
    setBusy(true);
    setProblem('');
    const approval = needsManager ? { staff_id: approverId, pin } : undefined;
    try {
      if (item) await api.post(`/order-items/${item.id}/cancel`, { quantity, reason: why, approval });
      else await api.post(`/orders/${order.id}/cancel`, { reason: why, approval });
      await refresh();
      onClose();
    } catch (error) {
      if (error instanceof RequestError && error.code === 'APPROVAL_REQUIRED') setNeedsManager(true);
      else setProblem(error instanceof RequestError ? error.message : 'This could not be cancelled.');
      if (error instanceof RequestError && error.code === 'WRONG_PIN') setPin('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title={item ? `Cancel ${item.name}` : `Cancel order ${order.order_no}`} onClose={onClose}>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {item && item.quantity > 1 && (
          <div className="flex items-center gap-3">
            <span className="font-medium">How many</span>
            <Quantity name={item.name} value={quantity} min={1} max={item.quantity} onChange={setQuantity} />
          </div>
        )}
        <fieldset className="grid gap-2">
          <legend className="mb-2 font-medium">Why? It is kept in the records.</legend>
          {[...REASONS, 'other'].map((text) => (
            <label key={text} className="flex min-h-12 items-center gap-3 rounded-base border border-line px-3">
              <input
                type="radio"
                name="reason"
                checked={reason === text}
                onChange={() => setReason(text)}
                className="size-5 accent-brand"
              />
              {text === 'other' ? 'Another reason' : text}
            </label>
          ))}
          {reason === 'other' && (
            <input
              aria-label="Reason"
              value={other}
              maxLength={120}
              autoFocus
              onChange={(event) => setOther(event.target.value)}
              className="min-h-12 rounded-base border border-line px-3"
            />
          )}
        </fieldset>
        {needsManager && (
          <fieldset className="grid gap-3 rounded-base bg-wait-soft p-4">
            <legend className="sr-only">Manager approval</legend>
            <p className="text-wait">
              The kitchen may have started, or it was sent over 5 minutes ago. A manager confirms with their PIN.
            </p>
            {approvers.data && !approvers.data.length && (
              <p>Nobody here can confirm this. Give a manager or owner a PIN under Staff.</p>
            )}
            <div className="flex flex-wrap gap-2">
              {approvers.data?.map((a) => (
                <Button
                  key={a.id}
                  look="plain"
                  aria-pressed={approverId === a.id}
                  className={approverId === a.id ? '!border-ink !bg-ink !text-white' : ''}
                  onClick={() => setApproverId(a.id)}
                >
                  {a.display_name}
                </Button>
              ))}
            </div>
            {approverId && (
              <input
                aria-label="Manager’s PIN"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                maxLength={6}
                value={pin}
                autoFocus
                onChange={(event) => setPin(event.target.value.replace(/\D/g, ''))}
                className="min-h-12 rounded-base border border-line bg-white px-3 text-xl tracking-[0.3em]"
              />
            )}
          </fieldset>
        )}
        {problem && <Notice tone="late">{problem}</Notice>}
        <Button
          type="submit"
          look="danger"
          disabled={busy || !why || (needsManager && (!approverId || pin.length < 4))}
        >
          Cancel {what}
        </Button>
      </form>
    </Dialog>
  );
}

export function MoveDialog({ table, floor, onClose }: { table: FloorTable; floor: Floor; onClose: () => void }) {
  const refresh = useRefresh('floor', 'visit', 'orders');
  const navigate = useNavigate();
  const [problem, setProblem] = useState('');
  const free = floor.tables.filter((t) => !t.session && t.status !== 'blocked');
  const move = async (to: FloorTable) => {
    try {
      await api.post(`/sessions/${table.session?.id}/transfer`, { from_table_id: table.id, to_table_id: to.id });
      await refresh();
      onClose();
      await navigate({ to: '/tables/$id', params: { id: to.id } }); // where the party is now
    } catch (error) {
      setProblem(error instanceof RequestError ? error.message : 'The party could not be moved.');
      await refresh();
    }
  };
  return (
    <Dialog title={`Move table ${table.label} to`} onClose={onClose}>
      <p className="mb-4 text-quiet">Orders, calls and guests’ phones go along.</p>
      {free.length ? <TableChoices tables={free} onPick={move} /> : <p>No table is free at the moment.</p>}
      {problem && (
        <div className="mt-4">
          <Notice tone="late">{problem}</Notice>
        </div>
      )}
    </Dialog>
  );
}

/** A free table becomes part of this party; an occupied one shares one bill with it from now on. */
export function JoinDialog({ table, floor, onClose }: { table: FloorTable; floor: Floor; onClose: () => void }) {
  const refresh = useRefresh('floor', 'visit', 'orders', 'history');
  const [asking, setAsking] = useState<FloorTable | null>(null);
  const [problem, setProblem] = useState('');
  const own = table.session?.id;
  const others = floor.tables.filter((t) => t.session?.id !== own && t.status !== 'blocked');
  const join = async (other: FloorTable) => {
    try {
      await api.post(`/sessions/${own}/merge`, { table_id: other.id, session_id: other.session?.id ?? null });
      await refresh();
      onClose();
    } catch (error) {
      setAsking(null);
      setProblem(error instanceof RequestError ? error.message : 'The tables could not be joined.');
      await refresh();
    }
  };
  return (
    <Dialog title={`Join table ${table.label} with`} onClose={onClose}>
      {asking ? (
        <div className="grid gap-4">
          <p>
            Table {asking.label} has its own guests and orders
            {asking.session ? ` (${formatRupees(asking.session.total_paise)})` : ''}. From now on both tables share one
            bill. This cannot be split again.
          </p>
          <Button onClick={() => join(asking)}>
            Join tables {table.label} and {asking.label}
          </Button>
          <Button look="plain" onClick={() => setAsking(null)}>
            Choose another table
          </Button>
        </div>
      ) : others.length ? (
        <TableChoices tables={others} onPick={(t) => (t.session ? setAsking(t) : join(t))} />
      ) : (
        <p>There is no other table.</p>
      )}
      {problem && (
        <div className="mt-4">
          <Notice tone="late">{problem}</Notice>
        </div>
      )}
    </Dialog>
  );
}

function TableChoices({ tables, onPick }: { tables: FloorTable[]; onPick: (table: FloorTable) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(5.5rem,1fr))] gap-2">
      {tables.map((t) => (
        <li key={t.id}>
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onPick(t);
              } finally {
                setBusy(false);
              }
            }}
            className={`flex min-h-16 w-full flex-col items-start justify-between rounded-base border p-2 text-left ${
              t.session ? 'border-brand bg-brand text-white' : 'border-line bg-white'
            }`}
          >
            <span className="text-xl font-semibold">{t.label}</span>
            <span className="text-sm">{t.session ? formatRupees(t.session.total_paise) : `${t.seats} seats`}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
