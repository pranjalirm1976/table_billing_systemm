// Orders waiting for a person, calls for a waiter, and the day's orders.
import type { OrderHistory, PrepStatus, QrOrdering, ServiceKind, StaffOrder } from '@pos/contracts';
import { api, Button, Dialog, Field, FoodMark, Form, formatClock, formatRupees, Notice, useAction } from '@pos/ui';
import { Link } from '@tanstack/react-router';
import { createContext, type ReactNode, useContext, useState } from 'react';
import type { useAlarm } from './alarm.ts';
import { useBranchId, useHistory, useInbox, useQrOrdering, useRefresh } from './data.ts';
import { minutesSince, useNow } from './now.ts';
import { useCan, useMe } from './session.ts';
import { Loading, PageTitle } from './shell.tsx';

export const SERVICE_LABELS: Record<ServiceKind, string> = { call_waiter: 'Calls waiter', request_bill: 'Wants bill' };

export const AlarmContext = createContext<ReturnType<typeof useAlarm> | null>(null);

const useOrderRefresh = () => useRefresh('orders', 'floor', 'visit');

/** One tap, from the floor, the inbox or the table. */
export function AcceptButton({
  ids,
  label = 'Accept',
  className,
}: {
  ids: string[];
  label?: string;
  className?: string;
}) {
  const refresh = useOrderRefresh();
  const { run, busy, error } = useAction();
  return (
    <>
      <Button
        className={className}
        disabled={busy}
        onClick={() =>
          run(async () => {
            try {
              await api.post('/orders/approve', { order_ids: ids });
            } finally {
              await refresh(); // also when a colleague was faster
            }
          })
        }
      >
        {label}
      </Button>
      {error}
    </>
  );
}

export function DoneButton({ id, label, className }: { id: string; label: string; className?: string }) {
  const refresh = useOrderRefresh();
  const { run, busy, error } = useAction();
  return (
    <>
      <Button
        look="plain"
        className={className}
        disabled={busy}
        onClick={() =>
          run(async () => {
            await api.post(`/service-requests/${id}/resolve`);
            await refresh();
          })
        }
      >
        {label}
      </Button>
      {error}
    </>
  );
}

/** Cooked food, waiting to be carried to its table. One tap once it is on the table. */
export function ReadyList() {
  const can = useCan();
  const query = useInbox(can('orders.approve'));
  const now = useNow();
  const ready = query.data?.ready ?? [];
  if (!ready.length) return null;
  return (
    <section className="mb-6 grid gap-2">
      <h2 className="font-semibold">Ready in the kitchen</h2>
      <ul className="grid gap-2">
        {ready.map((ticket) => (
          <li
            key={ticket.id}
            className="flex flex-wrap items-center justify-between gap-3 rounded-base border border-brand bg-brand-soft py-2 pr-2 pl-4"
          >
            <span className="min-w-0">
              <strong className="text-lg">Table {ticket.table}</strong>{' '}
              <span className="text-quiet">
                ready <Ago since={ticket.ready_at} now={now} />
              </span>
              <span className="block">{ticket.items.map((item) => `${item.quantity} × ${item.name}`).join(', ')}</span>
            </span>
            {can('orders.serve') && <ServedButton id={ticket.id} table={ticket.table} />}
          </li>
        ))}
      </ul>
    </section>
  );
}

function ServedButton({ id, table }: { id: string; table: string }) {
  const refresh = useRefresh('orders', 'visit', 'kitchen');
  const { run, busy, error } = useAction();
  return (
    <>
      <Button
        disabled={busy}
        aria-label={`Served at table ${table}`}
        onClick={() =>
          run(async () => {
            try {
              await api.post(`/kitchen/tickets/${id}/serve`, {});
            } finally {
              await refresh(); // also when a colleague carried it already
            }
          })
        }
      >
        Served
      </Button>
      {error}
    </>
  );
}

/** How far the kitchen is. Nothing before it starts: "sent" is already said by the order. */
export const PREP_LABELS: Partial<Record<PrepStatus, string>> = {
  preparing: 'Cooking',
  ready: 'Ready',
  served: 'Served',
};

const REASONS = ['A dish has run out', 'The kitchen is closed', 'We found nobody at this table'];

function RejectDialog({ order, onClose }: { order: StaffOrder; onClose: () => void }) {
  const refresh = useOrderRefresh();
  const { run, busy, error } = useAction();
  const [other, setOther] = useState(false);
  const reject = async (reason?: string) => {
    try {
      await api.post(`/orders/${order.id}/reject`, { reason });
    } finally {
      await refresh();
    }
    onClose();
  };
  return (
    <Dialog title={`Reject order ${order.order_no}, table ${order.table}`} onClose={onClose}>
      <div className="grid gap-3">
        <p className="text-quiet">Why? The guest sees the reason.</p>
        {REASONS.map((reason) => (
          <Button key={reason} look="danger" disabled={busy} onClick={() => run(() => reject(reason))}>
            {reason}
          </Button>
        ))}
        {error}
        {other ? (
          <Form submit="Reject order" look="danger" onSubmit={({ reason }) => reject(reason)}>
            <Field label="Other reason" name="reason" maxLength={120} autoComplete="off" autoFocus />
          </Form>
        ) : (
          <Button look="link" className="justify-self-start" onClick={() => setOther(true)}>
            Other reason
          </Button>
        )}
      </div>
    </Dialog>
  );
}

export const OrderLines = ({ order }: { order: StaffOrder }) => (
  <ul className="grid gap-1">
    {order.items.map((item) => (
      <li key={item.id} className="flex justify-between gap-4">
        <span className="flex min-w-0 items-start gap-2">
          <span className="min-w-6 text-right font-semibold tabular-nums">{item.quantity} ×</span>
          <span className="flex h-[1.5em] items-center">
            <FoodMark type={item.food_type} />
          </span>
          <span className={`min-w-0 ${item.quantity ? '' : 'text-quiet line-through'}`}>
            {item.name}
            {(item.size || item.options.length > 0) && (
              <span className="text-quiet"> {[item.size, ...item.options].filter(Boolean).join(', ')}</span>
            )}
            {item.instructions && <strong className="block break-words">{item.instructions}</strong>}
            {item.cancelled && (
              <span className="block text-sm text-late">
                {item.cancelled.quantity} cancelled: {item.cancelled.reason}
              </span>
            )}
          </span>
        </span>
        <span className="tabular-nums">{formatRupees(item.total_paise)}</span>
      </li>
    ))}
  </ul>
);

/** Accept is large and first. Rejecting asks for a reason, so it cannot happen by accident. */
export function Decide({ order }: { order: StaffOrder }) {
  const [rejecting, setRejecting] = useState(false);
  if (!useCan()('orders.approve')) return null;
  return (
    <div className="grid grid-cols-[1fr_auto] gap-2">
      <AcceptButton ids={[order.id]} label={`Accept ${formatRupees(order.total_paise)}`} />
      <Button look="plain" aria-label={`Reject order ${order.order_no}`} onClick={() => setRejecting(true)}>
        Reject
      </Button>
      {rejecting && <RejectDialog order={order} onClose={() => setRejecting(false)} />}
    </div>
  );
}

const STATUS = { pending_approval: 'Waiting', confirmed: 'Accepted', rejected: 'Rejected', cancelled: 'Cancelled' };

export function orderStatus(order: StaffOrder) {
  if (order.source === 'waiter')
    return order.status === 'confirmed' ? `Taken by ${order.taken_by}` : STATUS[order.status];
  if (order.status === 'confirmed' && !order.decided_by) return 'Accepted automatically';
  return `${STATUS[order.status]}${order.decided_by ? ` by ${order.decided_by}` : ''}`;
}

export function OrdersPage() {
  const query = useInbox();
  const now = useNow();
  const can = useCan();
  const qr = useQrOrdering();
  if (!query.data) return <Loading query={query} />;
  const { waiting, requests, ready } = query.data;
  const nothing = !waiting.length && !requests.length && !ready.length;
  return (
    <>
      <PageTitle title="Orders" action={<SoundSwitch />} />
      {qr.data?.enabled && qr.data.state !== 'open' && (
        <div className="mb-6">
          <QrState qr={qr.data} />
        </div>
      )}
      {requests.length > 0 && (
        <ul className="mb-6 grid gap-2">
          {requests.map((request) => (
            <li
              key={request.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-base border border-wait bg-wait-soft py-2 pr-2 pl-4"
            >
              <span className="text-wait">
                <strong className="text-lg">Table {request.table}</strong> {SERVICE_LABELS[request.kind].toLowerCase()},{' '}
                <Ago since={request.created_at} now={now} />
              </span>
              <DoneButton id={request.id} label="Done" />
            </li>
          ))}
        </ul>
      )}
      <ReadyList />
      {waiting.length > 0 && (
        <ul className="grid items-start gap-4 lg:grid-cols-2">
          {waiting.map((order) => (
            <li key={order.id} className="grid gap-4 rounded-base border-2 border-wait bg-white p-4">
              <h2 className="flex items-baseline justify-between gap-4">
                <span className="text-2xl font-semibold">Table {order.table}</span>
                <span className="text-wait">
                  <Ago since={order.placed_at} now={now} />
                </span>
              </h2>
              <OrderLines order={order} />
              <Decide order={order} />
            </li>
          ))}
        </ul>
      )}
      {nothing && (
        <p className="text-quiet">
          {qr.data && !qr.data.enabled ? (
            <>
              Guests can send orders here from their phones.{' '}
              {can('tables.manage') && (
                <Link to="/settings/qr" className="font-semibold text-brand underline underline-offset-4">
                  Set up QR ordering
                </Link>
              )}
            </>
          ) : (
            'Nothing is waiting. New orders ring here.'
          )}
        </p>
      )}
      <OrderHistoryList />
    </>
  );
}

/** Today's decided orders for everyone; earlier days for those who see reports. */
function OrderHistoryList() {
  const can = useCan();
  const [date, setDate] = useState<string | undefined>(undefined);
  const query = useHistory(date);
  const [more, setMore] = useState<StaffOrder[]>([]);
  const [next, setNext] = useState<number | null | undefined>(undefined);
  const { run, busy, error } = useAction();
  const branchId = useBranchId();
  const orders = [...(query.data?.orders ?? []), ...more];
  const after = next === undefined ? query.data?.next : next;
  const pick = (value: string) => {
    setDate(value || undefined);
    setMore([]);
    setNext(undefined);
  };
  return (
    <section className="mt-8 grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{date ? 'Orders of' : 'Earlier today'}</h2>
        {can('reports.view') && (
          <input
            type="date"
            aria-label="Day"
            value={date ?? query.data?.date ?? ''}
            max={new Date().toISOString().slice(0, 10)}
            onChange={(event) => pick(event.target.value)}
            className="min-h-12 rounded-base border border-line bg-white px-3"
          />
        )}
      </div>
      {!query.data && <Loading query={query} />}
      {query.data && !orders.length && <p className="text-quiet">No orders on this day.</p>}
      {orders.length > 0 && (
        <ul className="divide-y divide-line border-y border-line bg-white">
          {orders.map((order) => (
            <li key={order.id}>
              <details>
                <summary className="grid min-h-12 grid-cols-[auto_1fr_auto] items-center gap-4 px-4 py-2">
                  <span className="font-semibold">Table {order.table}</span>
                  <span className={order.status === 'confirmed' ? 'text-quiet' : 'text-late'}>
                    {orderStatus(order)}, {formatClock(order.placed_at)}
                  </span>
                  <span className="tabular-nums">{formatRupees(order.total_paise)}</span>
                </summary>
                <div className="grid gap-2 px-4 pb-4">
                  <p className="text-sm text-quiet">
                    Order {order.order_no}
                    {order.taken_by && `, taken by ${order.taken_by}`}
                    {order.status_reason && `: ${order.status_reason}`}
                  </p>
                  <OrderLines order={order} />
                </div>
              </details>
            </li>
          ))}
        </ul>
      )}
      {after && (
        <Button
          look="plain"
          className="justify-self-start"
          disabled={busy}
          onClick={() =>
            run(async () => {
              const day = date ?? query.data?.date ?? '';
              const page = await api.get<OrderHistory>(
                `/branches/${branchId}/orders/history?date=${day}&before=${after}`,
              );
              setMore((list) => [...list, ...page.orders]);
              setNext(page.next);
            })
          }
        >
          Show older orders
        </Button>
      )}
      {error}
    </section>
  );
}

function Ago({ since, now }: { since: string; now: number }) {
  const minutes = minutesSince(since, now);
  return <span className="tabular-nums">{minutes ? `${minutes} min ago` : 'just now'}</span>;
}

function SoundSwitch() {
  const alarm = useContext(AlarmContext);
  const { device } = useMe();
  if (!alarm || !device) return null;
  return (
    <label className="flex min-h-12 items-center gap-2">
      <input
        type="checkbox"
        checked={!alarm.muted}
        onChange={(event) => alarm.setMuted(!event.target.checked)}
        className="size-5 accent-brand"
      />
      Ring on this device
    </label>
  );
}

/** Says in one sentence whether guests can order now and, if not, what to do. */
export function QrState({ qr }: { qr: QrOrdering }) {
  const text: Record<QrOrdering['state'], ReactNode> = {
    open: 'Guests can order now.',
    off: 'Guests can read the menu with their phones, but not order.',
    plan: 'Your plan does not include QR ordering. Guests can read the menu, but not order.',
    paused: <>Paused until {formatClock(qr.paused_until ?? '')}. Guests are asked to order with your staff.</>,
    offline:
      'Guests cannot order now, because no till or waiter phone is connected and nobody would see it. Open this app on one of them and keep its screen on.',
  };
  return <Notice tone={qr.state === 'open' || qr.state === 'off' ? 'info' : 'wait'}>{text[qr.state]}</Notice>;
}
