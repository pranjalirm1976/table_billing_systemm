import type { GuestHome, GuestVisit, OrderStatus, PrepStatus, ServiceKind } from '@pos/contracts';
import { api, Button, formatRupees, useAction } from '@pos/ui';

/** Only what the restaurant has really done. "Sent" is not "accepted". */
const STATUS: Record<OrderStatus, string> = {
  pending_approval: 'Sent to the restaurant',
  confirmed: 'Accepted',
  rejected: 'Not accepted',
  cancelled: 'Cancelled',
};
/** Shown once the kitchen has really started. */
const PREP: Partial<Record<PrepStatus, string>> = {
  preparing: 'Preparing',
  ready: 'Ready, on its way',
  served: 'Served',
};
const LATE_SECONDS = 180;

export function TableView({ home, setVisit }: { home: GuestHome; setVisit: (visit: GuestVisit) => void }) {
  const { visit } = home;
  const { run, busy, error } = useAction();
  const ask = (kind: ServiceKind) =>
    run(async () => setVisit(await api.post<GuestVisit>('/public/service-requests', { kind })));
  const askButton = (kind: ServiceKind, label: string, done: string) => {
    const asked = visit.requests.includes(kind);
    return (
      <Button look="plain" disabled={busy || asked} onClick={() => ask(kind)}>
        {asked ? done : label}
      </Button>
    );
  };
  const orders = [...visit.orders].reverse();

  return (
    <main className="grid gap-6 px-4 pt-5">
      {visit.total_paise > 0 && (
        <p className="flex items-baseline justify-between gap-4 border-b-2 border-ink pb-3">
          <span className="text-lg">
            So far
            {home.tax_added && <span className="text-quiet">, without taxes</span>}
          </span>
          <span className="text-3xl font-semibold tabular-nums">{formatRupees(visit.total_paise)}</span>
        </p>
      )}
      {visit.can_order && (
        <div className="grid gap-3">
          <div className="flex gap-3 *:grow">
            {askButton('call_waiter', 'Call waiter', 'Waiter called')}
            {visit.total_paise > 0 && askButton('request_bill', 'Ask for the bill', 'Bill asked for')}
          </div>
          {error}
        </div>
      )}
      {orders.length ? (
        <ol className="grid gap-6">
          {orders.map((order) => {
            const refused = order.status === 'rejected' || order.status === 'cancelled';
            const waiting = order.status === 'pending_approval';
            const late = waiting && order.waiting_seconds >= LATE_SECONDS;
            return (
              <li key={order.id}>
                <h2 className="flex items-baseline justify-between gap-4 border-b border-line pb-1">
                  <span
                    className={`text-lg font-semibold ${refused ? 'text-late' : waiting ? 'text-wait' : 'text-brand'}`}
                  >
                    {STATUS[order.status]}
                  </span>
                  <span className="text-sm text-quiet">
                    Order {order.order_no}
                    {order.mine ? '' : ', from another phone'}
                  </span>
                </h2>
                {order.status_reason && <p className="pt-2 text-late">{order.status_reason}</p>}
                {late && <p className="pt-2 text-wait">This takes longer than usual. Please speak to our staff.</p>}
                <ul className={refused ? 'text-quiet line-through' : ''}>
                  {order.items.map((item) => (
                    <li key={item.id} className="flex justify-between gap-4 pt-2">
                      <span>
                        <span className={item.quantity || refused ? '' : 'text-quiet line-through'}>
                          <span className="tabular-nums">
                            {refused ? item.quantity + (item.cancelled?.quantity ?? 0) : item.quantity} ×{' '}
                          </span>
                          {item.name}
                        </span>
                        {(item.size || item.options.length > 0 || item.instructions) && (
                          <span className="block text-sm text-quiet">
                            {[item.size, ...item.options, item.instructions].filter(Boolean).join(', ')}
                          </span>
                        )}
                        {order.status === 'confirmed' && item.quantity > 0 && PREP[item.status] && (
                          <span
                            className={`block text-sm ${item.status === 'ready' ? 'font-semibold text-brand' : 'text-quiet'}`}
                          >
                            {PREP[item.status]}
                          </span>
                        )}
                        {item.cancelled && !refused && (
                          <span className="block text-sm text-late no-underline">
                            {item.cancelled.quantity} taken back: {item.cancelled.reason}
                          </span>
                        )}
                      </span>
                      <span className="tabular-nums">{formatRupees(item.total_paise)}</span>
                    </li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="text-quiet">
          Nothing ordered from this phone yet. After your first order you see here what everyone at the table ordered.
        </p>
      )}
    </main>
  );
}
