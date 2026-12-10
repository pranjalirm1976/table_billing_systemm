// The kitchen screen: dark, large, read from two metres and worked with one tap.
import type { KitchenItem, KitchenTicket, Station } from '@pos/contracts';
import { api, RequestError } from '@pos/ui';
import { Link } from '@tanstack/react-router';
import { type ReactNode, useContext, useEffect, useId, useRef, useState } from 'react';
import { useAlarm } from './alarm.ts';
import { useKitchen, useRefresh, useStations } from './data.ts';
import { minutesSince, useNow } from './now.ts';
import { PrintProblems } from './printers.tsx';
import { useCan, useMe } from './session.ts';
import { ShellContext } from './shell.tsx';

const STATION = 'kitchen-station';

export function KitchenPage() {
  const can = useCan();
  const me = useMe();
  const shell = useContext(ShellContext);
  const stations = useStations();
  const [chosen, setChosen] = useState(() => localStorage.getItem(STATION) ?? '');
  // A station that was removed since: show everything rather than nothing.
  const stationId = stations.data?.some((s) => s.id === chosen) ? chosen : '';
  const board = useKitchen(stationId);
  const now = useNow();
  const tickets = board.data?.tickets ?? [];
  const cooking = tickets.filter((t) => t.status !== 'ready');
  const ready = tickets.filter((t) => t.status === 'ready');
  const fresh = tickets.filter((t) => t.status === 'new' || t.status === 'accepted').length;
  // Rings for each new ticket. Not again every 20 seconds: in one-tap kitchens tickets stay new while cooking.
  const alarm = useAlarm(fresh, Boolean(me.device), false);

  const pick = (id: string) => {
    localStorage.setItem(STATION, id);
    setChosen(id);
  };
  const lateAfter = (ticket: KitchenTicket) =>
    stations.data?.find((s) => s.id === ticket.station_id)?.late_after_minutes ?? null;

  return (
    <div className="flex min-h-dvh flex-col bg-night text-night-ink">
      <header className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-night-line px-4 py-2 md:px-6">
        <StationTabs stations={stations.data ?? []} chosen={stationId} onPick={pick} />
        <p role="status" className="ml-auto flex items-center gap-2 text-lg">
          <span className={`size-3 rounded-full ${shell?.live ? 'bg-night-go' : 'bg-night-late'}`} />
          {shell?.live ? 'Live' : 'Reconnecting'}
        </p>
        <Clock now={now} />
        <nav className="flex items-center gap-1">
          {can('tables.operate') && <TopLink to="/">Floor</TopLink>}
          {can('menu.availability') && <TopLink to="/sold-out">Sold out</TopLink>}
          {shell && (
            <button type="button" onClick={shell.leave} className="min-h-16 px-4 text-lg text-night-quiet">
              {me.device ? 'Lock' : 'Log out'}
            </button>
          )}
        </nav>
      </header>
      {!me.subscription.entitlements.kitchen_display && (
        <p className="bg-night-wait px-6 py-4 text-xl font-semibold text-night">
          {me.subscription.status === 'restricted'
            ? 'The kitchen screen stopped when the plan ended. Tickets still print. The owner can renew under Settings, Plan.'
            : 'The kitchen screen is part of the Professional plan. Tickets still print.'}
        </p>
      )}
      {alarm.blocked && (
        // Any tap turns the sound on; this one only says so.
        <button type="button" className="bg-night-wait px-6 py-4 text-left text-xl font-semibold text-night">
          Tap here to turn on the sound for new tickets.
        </button>
      )}
      <div className="px-4 pt-4 empty:hidden md:px-6">
        <PrintProblems dark />
      </div>
      <main className="flex-1 px-4 py-4 md:px-6">
        {!board.data ? (
          <p role="status" className="text-xl text-night-quiet">
            {board.error ? errorText(board.error) : 'Loading'}
          </p>
        ) : !tickets.length ? (
          <p className="py-16 text-center text-2xl text-night-quiet">
            Nothing to cook. New tickets appear here{me.device ? ' and ring' : ''}.
          </p>
        ) : (
          <>
            <ul className="grid grid-cols-[repeat(auto-fill,minmax(19rem,1fr))] items-start gap-4">
              {cooking.map((ticket) => (
                <li key={ticket.id}>
                  <TicketCard
                    ticket={ticket}
                    oneTap={board.data.one_tap}
                    now={now}
                    lateAfter={lateAfter(ticket)}
                    showStation={!stationId}
                  />
                </li>
              ))}
            </ul>
            {ready.length > 0 && (
              <section className="mt-8 grid gap-3">
                <h2 className="text-xl text-night-quiet">Ready, waiting to be carried out</h2>
                <ul className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-3">
                  {ready.map((ticket) => (
                    <li key={ticket.id}>
                      <ReadyCard ticket={ticket} now={now} />
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </main>
      <ToMakeNow tickets={cooking} />
    </div>
  );
}

const errorText = (error: Error) =>
  error instanceof RequestError ? error.message : 'The tickets could not be loaded.';

function TopLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="flex min-h-16 items-center px-4 text-lg text-night-quiet hover:text-night-ink">
      {children}
    </Link>
  );
}

function StationTabs({
  stations,
  chosen,
  onPick,
}: {
  stations: Station[];
  chosen: string;
  onPick: (id: string) => void;
}) {
  if (stations.length < 2) return <h1 className="text-2xl font-semibold">{stations[0]?.name ?? 'Kitchen'}</h1>;
  const tabs = [{ id: '', name: 'All stations' }, ...stations];
  return (
    <nav aria-label="Station" className="flex flex-wrap gap-1">
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          aria-pressed={tab.id === chosen}
          onClick={() => onPick(tab.id)}
          className={`min-h-16 rounded-base px-5 text-xl font-semibold ${
            tab.id === chosen ? 'bg-night-ink text-night' : 'text-night-quiet hover:text-night-ink'
          }`}
        >
          {tab.name}
        </button>
      ))}
    </nav>
  );
}

function Clock({ now }: { now: number }) {
  const time = new Date(now).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
  return <p className="text-lg tabular-nums text-night-quiet">{time}</p>;
}

/** True until `at`, then false, without a timer that ticks every second for every card. */
function useBefore(at: string | null) {
  const [, redraw] = useState(0);
  const left = at ? Date.parse(at) - Date.now() : 0;
  useEffect(() => {
    if (left <= 0) return;
    const timer = setTimeout(() => redraw((n) => n + 1), left + 50);
    return () => clearTimeout(timer);
  }, [left]);
  return left > 0;
}

/** Sends one tap. A second tap while the first is on its way does nothing. */
function useTap() {
  const refresh = useRefresh('kitchen');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (path: string, body?: object) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await api.post(path, body);
    } catch (caught) {
      setError(caught instanceof RequestError ? caught.message : 'That did not work. Try again.');
    } finally {
      setBusy(false);
      // Also after a failure: a colleague may have been faster.
      await refresh();
    }
  };
  return { run, busy, error };
}

function TicketCard({
  ticket,
  oneTap,
  now,
  lateAfter,
  showStation,
}: {
  ticket: KitchenTicket;
  oneTap: boolean;
  now: number;
  lateAfter: number | null;
  showStation: boolean;
}) {
  const can = useCan();
  const tap = useTap();
  const [more, setMore] = useState(false);
  const canUndo = useBefore(ticket.undo_until);
  const minutes = minutesSince(ticket.created_at, now);
  const late = lateAfter !== null && minutes >= lateAfter;
  const fresh = ticket.status === 'new' || ticket.status === 'accepted';
  const next = fresh && !oneTap ? { to: 'preparing', label: 'Start' } : { to: 'ready', label: 'Ready' };
  const border = late ? 'border-night-late' : fresh ? 'border-night-wait' : 'border-night-line';

  return (
    <article className={`grid rounded-base border-2 bg-night-card ${border}`} aria-label={`Table ${ticket.table}`}>
      <header className="flex items-baseline justify-between gap-3 px-4 pt-3">
        <h2 className="text-2xl font-semibold">Table {ticket.table}</h2>
        <span
          className={`text-xl font-semibold tabular-nums ${late ? 'text-night-late' : fresh ? 'text-night-wait' : 'text-night-quiet'}`}
        >
          {late ? `Late, ${minutes} min` : fresh && minutes < 1 ? 'New' : `${minutes} min`}
        </span>
      </header>
      <p className="px-4 text-night-quiet">
        Ticket {ticket.ticket_no}
        {showStation && `, ${ticket.station}`}
        {ticket.taken_by && `, ${ticket.taken_by}`}
        {ticket.status === 'preparing' && ', cooking'}
      </p>
      <ul className="grid gap-3 px-4 py-4">
        {ticket.items.map((item) => (
          <Dish key={item.id} item={item} />
        ))}
      </ul>
      {tap.error && (
        <p role="alert" className="px-4 pb-3 text-lg text-night-late">
          {tap.error}
        </p>
      )}
      {can('kitchen.update') && (
        <footer className="grid grid-cols-[1fr_auto] border-t border-night-line">
          <button
            type="button"
            disabled={tap.busy}
            onClick={() => tap.run(`/kitchen/tickets/${ticket.id}/advance`, { to: next.to })}
            className={`min-h-20 rounded-bl-base text-2xl font-semibold disabled:opacity-60 ${
              next.to === 'ready' ? 'bg-night-go text-night' : 'bg-night-ink text-night'
            }`}
          >
            {next.label}
          </button>
          <button
            type="button"
            aria-label={`More for table ${ticket.table}`}
            onClick={() => setMore(true)}
            className="min-h-20 min-w-20 px-4 text-lg text-night-quiet hover:text-night-ink"
          >
            More
          </button>
        </footer>
      )}
      {canUndo && (
        <button
          type="button"
          disabled={tap.busy}
          onClick={() => tap.run(`/kitchen/tickets/${ticket.id}/undo`)}
          className="min-h-16 border-t border-night-line text-lg text-night-quiet hover:text-night-ink"
        >
          Undo last tap
        </button>
      )}
      {more && <MoreDialog ticket={ticket} onClose={() => setMore(false)} />}
    </article>
  );
}

/** Special instructions are as large as the dish: missing one means cooking it again. */
function Dish({ item }: { item: KitchenItem }) {
  const done = item.status === 'ready' || item.status === 'served';
  const gone = item.quantity === 0;
  return (
    <li className={`grid gap-1 ${done || gone ? 'text-night-quiet' : ''}`}>
      <p className="flex gap-3 text-2xl leading-tight">
        <span className="min-w-10 text-right font-semibold tabular-nums">{item.quantity}×</span>
        <span className={`min-w-0 font-semibold ${gone ? 'line-through' : ''}`}>
          {item.name}
          {item.size && <span className="font-normal"> {item.size}</span>}
          {done && !gone && <span className="ml-2 text-lg font-normal text-night-go">ready</span>}
        </span>
      </p>
      {item.options.length > 0 && <p className="pl-13 text-lg text-night-quiet">{item.options.join(', ')}</p>}
      {item.instructions && (
        <p className="ml-13 border-l-4 border-night-ink pl-3 text-2xl font-semibold break-words">{item.instructions}</p>
      )}
      {item.cancelled_quantity > 0 && (
        <p className="pl-13 text-lg text-night-late">{item.cancelled_quantity} cancelled</p>
      )}
    </li>
  );
}

function ReadyCard({ ticket, now }: { ticket: KitchenTicket; now: number }) {
  const tap = useTap();
  const canUndo = useBefore(ticket.undo_until);
  const can = useCan();
  const dishes = ticket.items.filter((i) => i.quantity > 0);
  return (
    <article className="grid gap-2 rounded-base border border-night-line px-4 py-3 text-night-quiet">
      <p className="flex items-baseline justify-between gap-3">
        <span className="text-xl font-semibold text-night-ink">Table {ticket.table}</span>
        <span className="tabular-nums">{ticket.ready_at ? `${minutesSince(ticket.ready_at, now)} min` : ''}</span>
      </p>
      <p>{dishes.map((i) => `${i.quantity}× ${i.name}`).join(', ')}</p>
      {tap.error && (
        <p role="alert" className="text-night-late">
          {tap.error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {canUndo && (
          <button
            type="button"
            disabled={tap.busy}
            onClick={() => tap.run(`/kitchen/tickets/${ticket.id}/undo`)}
            className="min-h-16 rounded-base border border-night-line px-4 text-lg hover:text-night-ink"
          >
            Undo, not ready
          </button>
        )}
        {can('orders.serve') && (
          <button
            type="button"
            disabled={tap.busy}
            onClick={() => tap.run(`/kitchen/tickets/${ticket.id}/serve`, {})}
            className="min-h-16 rounded-base border border-night-line px-4 text-lg hover:text-night-ink"
          >
            Served
          </button>
        )}
      </div>
    </article>
  );
}

/** Less frequent work: one dish ready, a dish that cannot be made, printing again. */
function MoreDialog({ ticket, onClose }: { ticket: KitchenTicket; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const tap = useTap();
  const can = useCan();
  const [cannot, setCannot] = useState<KitchenItem | null>(null);
  const [soldOut, setSoldOut] = useState(true);
  useEffect(() => ref.current?.showModal(), []);
  const close = () => ref.current?.close();
  const act = async (path: string, body?: object) => {
    await tap.run(path, body);
    close();
  };
  const open = ticket.items.filter((i) => i.quantity > 0 && i.status !== 'ready' && i.status !== 'served');
  const big = 'min-h-16 rounded-base px-5 text-xl font-semibold disabled:opacity-60';

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      aria-labelledby={heading}
      className="m-auto w-[min(36rem,calc(100vw-2rem))] rounded-base bg-night-card p-6 text-night-ink backdrop:bg-black/70"
    >
      <div className="mb-4 flex items-start justify-between gap-4">
        <h2 id={heading} className="text-2xl font-semibold">
          Table {ticket.table}, ticket {ticket.ticket_no}
        </h2>
        <button type="button" onClick={close} className="-my-3 min-h-16 px-3 text-lg text-night-quiet">
          Close
        </button>
      </div>
      {cannot ? (
        <div className="grid gap-4">
          <p className="text-xl">
            Cancel {cannot.quantity}× {cannot.name}? The waiter and the guest see that it has run out.
          </p>
          {can('menu.availability') && (
            <label className="flex min-h-16 items-center gap-3 text-xl">
              <input
                type="checkbox"
                checked={soldOut}
                onChange={(event) => setSoldOut(event.target.checked)}
                className="size-7 accent-night-go"
              />
              Also sold out for the rest of today
            </label>
          )}
          <button
            type="button"
            disabled={tap.busy}
            onClick={() =>
              act(`/kitchen/order-items/${cannot.id}/cannot-make`, { sold_out: soldOut && can('menu.availability') })
            }
            className={`${big} bg-night-late text-night`}
          >
            Cancel {cannot.name}
          </button>
          <button type="button" onClick={() => setCannot(null)} className={`${big} border border-night-line`}>
            Back
          </button>
        </div>
      ) : (
        <div className="grid gap-5">
          {open.length > 1 && (
            <section className="grid gap-2">
              <h3 className="text-night-quiet">Only one dish is ready</h3>
              {open.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={tap.busy}
                  onClick={() => act(`/kitchen/tickets/${ticket.id}/advance`, { to: 'ready', item_ids: [item.id] })}
                  className={`${big} border border-night-line text-left`}
                >
                  {item.quantity}× {item.name} is ready
                </button>
              ))}
            </section>
          )}
          {open.length > 0 && (
            <section className="grid gap-2">
              <h3 className="text-night-quiet">A dish cannot be made</h3>
              {open.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setCannot(item)}
                  className={`${big} border border-night-late text-left text-night-late`}
                >
                  Cannot make {item.name}
                </button>
              ))}
            </section>
          )}
          <button
            type="button"
            disabled={tap.busy}
            onClick={() => act(`/kitchen/tickets/${ticket.id}/print`)}
            className={`${big} border border-night-line`}
          >
            Print the ticket again
          </button>
        </div>
      )}
      {tap.error && (
        <p role="alert" className="mt-4 text-lg text-night-late">
          {tap.error}
        </p>
      )}
    </dialog>
  );
}

/** What all open tickets of this screen still need, the most first. */
function ToMakeNow({ tickets }: { tickets: KitchenTicket[] }) {
  const totals = new Map<string, number>();
  for (const ticket of tickets) {
    for (const item of ticket.items) {
      if (!item.quantity || item.status === 'ready' || item.status === 'served') continue;
      const name = item.size ? `${item.name} ${item.size}` : item.name;
      totals.set(name, (totals.get(name) ?? 0) + item.quantity);
    }
  }
  if (!totals.size) return null;
  const list = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return (
    <footer className="sticky bottom-0 border-t border-night-line bg-night px-4 py-3 md:px-6">
      <p className="flex flex-wrap gap-x-6 gap-y-1 text-xl">
        <span className="text-night-quiet">To make now</span>
        {list.map(([name, count]) => (
          <span key={name}>
            <strong className="tabular-nums">{count}</strong> {name}
          </span>
        ))}
      </p>
    </footer>
  );
}
