import { Button, formatDate, Notice, RequestError } from '@pos/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { createContext, type ReactNode, useCallback, useEffect, useState } from 'react';
import { useAlarm } from './alarm.ts';
import { useInbox } from './data.ts';
import { useHeartbeat, useIdleLock, useLive } from './live.ts';
import { forgetScreens } from './offline.ts';
import { AlarmContext } from './orders.tsx';
import { type Outgoing, outbox, useOutbox, useOutboxSender } from './outbox.ts';
import { PrintProblems } from './printers.tsx';
import { leave as endSession, useCan, useMe } from './session.ts';

/** For screens that draw their own frame, like the kitchen's. */
export const ShellContext = createContext<{ live: boolean; leave: () => void } | null>(null);

export function Shell() {
  const me = useMe();
  const can = useCan();
  const client = useQueryClient();
  const live = useLive(me.branches[0]?.id);
  const onDevice = Boolean(me.device);

  const leave = useCallback(async () => {
    await endSession();
    // Nothing of this person's data may remain for the next one.
    await forgetScreens();
    client.clear();
    location.assign('/');
  }, [client]);
  useHeartbeat(onDevice);
  // Unlocking needs the server: without a connection the waiter would be locked out.
  // A kitchen screen hangs on the wall all evening and is never locked by itself.
  useIdleLock(onDevice && live && me.device?.kind !== 'kds', leave);
  useOutboxSender(client, live);
  const outgoing = useOutbox();
  const offline = useLongerThan(!live, 4_000);

  const accepts = can('orders.approve');
  const inbox = useInbox(accepts);
  // Cooked food that gets cold also waits for a person.
  const waiting =
    (inbox.data?.waiting.length ?? 0) + (inbox.data?.requests.length ?? 0) + (inbox.data?.ready.length ?? 0);
  // An owner who looks in from home should not be called to the table.
  const alarm = useAlarm(waiting, accepts && onDevice);
  useEffect(() => {
    document.title = `${waiting ? `(${waiting}) ` : ''}${me.restaurant.name}`;
  }, [waiting, me.restaurant.name]);

  const fullScreen = useRouterState({ select: (state) => state.location.pathname.startsWith('/kitchen') });
  const links = [
    { to: '/dashboard', label: 'Today', show: can('dashboard.view') },
    { to: '/', label: 'Floor', show: can('tables.operate') },
    { to: '/orders', label: 'Orders', show: accepts, count: waiting },
    {
      to: '/kitchen',
      label: 'Kitchen',
      show: can('kitchen.update') && Boolean(me.subscription.entitlements.kitchen_display),
    },
    { to: '/menu', label: 'Menu', show: can('menu.manage') },
    { to: '/sold-out', label: 'Sold out', show: can('menu.availability') },
    { to: '/staff', label: 'Staff', show: can('staff.manage') },
    { to: '/bills', label: 'Bills', show: can('bills.create') },
    { to: '/shift', label: 'Cash', show: can('shifts.operate') },
    { to: '/reports', label: 'Reports', show: can('reports.view') },
    { to: '/history', label: 'History', show: can('reports.view') },
    { to: '/settings', label: 'Settings', show: true },
    { to: '/help', label: 'Help', show: true },
  ].filter((l) => l.show);

  if (fullScreen) {
    return (
      <ShellContext value={{ live, leave }}>
        <Outlet />
      </ShellContext>
    );
  }
  return (
    <div className="min-h-dvh print:block md:grid md:grid-cols-[13rem_minmax(0,1fr)]">
      <header className="flex flex-col print:hidden border-line bg-white md:sticky md:top-0 md:h-dvh md:border-r">
        <div className="flex items-center justify-between gap-3 px-4 py-3 md:block md:px-5 md:py-5">
          <p className="truncate text-lg font-semibold">{me.restaurant.name}</p>
          <p
            role="status"
            className={`flex items-center gap-2 text-sm ${live ? 'text-quiet' : 'font-semibold text-late'}`}
          >
            <span className={`size-2 rounded-full ${live ? 'bg-brand' : 'bg-late'}`} />
            {live ? 'Live' : 'Reconnecting'}
          </p>
        </div>
        <nav aria-label="Main" className="flex overflow-x-auto border-y border-line md:flex-col md:border-0">
          {links.map((link) => (
            <Link
              key={link.to}
              to={link.to}
              activeOptions={{ exact: link.to === '/' }}
              className="flex min-h-12 items-center whitespace-nowrap border-b-4 border-transparent px-4 font-medium hover:text-brand md:border-b-0 md:border-l-4"
              activeProps={{ className: '!border-brand text-brand bg-brand-soft' }}
            >
              {link.label}
              {Boolean(link.count) && (
                <span className="ml-2 min-w-6 rounded-base bg-wait px-1.5 text-center text-white tabular-nums">
                  {link.count}
                  <span className="sr-only"> waiting</span>
                </span>
              )}
            </Link>
          ))}
          <button
            type="button"
            onClick={leave}
            className="ml-auto min-h-12 whitespace-nowrap px-4 text-left text-quiet hover:text-ink md:mt-4 md:ml-1"
          >
            {onDevice ? 'Lock' : 'Log out'}
          </button>
        </nav>
        <p className="mt-auto hidden px-5 py-4 text-sm text-quiet md:block">
          {me.staff.display_name}
          <br />
          {me.staff.role_name}
        </p>
      </header>
      <main className="mx-auto w-full max-w-6xl px-4 py-6 md:px-8 print:max-w-none print:p-0">
        {offline && (
          <div className="mb-4 print:hidden">
            <Notice tone="wait">
              Not connected. You can keep taking orders: they are saved on this device and sent when the connection is
              back.
            </Notice>
          </div>
        )}
        <OutboxNotices entries={outgoing} />
        <div className="mb-4 empty:hidden">
          <PrintProblems />
        </div>
        {can('subscription.manage') && <RenewalReminder />}
        {alarm.blocked && (
          <div className="mb-6 print:hidden">
            <Notice tone="wait">The sound for new orders is off. Tap anywhere to turn it on.</Notice>
          </div>
        )}
        <AlarmContext value={alarm}>
          <ShellContext value={{ live, leave }}>
            <Outlet />
          </ShellContext>
        </AlarmContext>
      </main>
    </div>
  );
}

/** True once `condition` has held for `ms`: connecting after a page load is not an outage. */
function useLongerThan(condition: boolean, ms: number) {
  const [long, setLong] = useState(false);
  useEffect(() => {
    if (!condition) return setLong(false);
    const timer = setTimeout(() => setLong(true), ms);
    return () => clearTimeout(timer);
  }, [condition, ms]);
  return long;
}

/** Orders this device holds. A refused one stays in view until someone decides about it. */
function OutboxNotices({ entries }: { entries: Outgoing[] }) {
  const navigate = useNavigate();
  const waiting = entries.filter((e) => e.state !== 'refused');
  const refused = entries.filter((e) => e.state === 'refused');
  if (!entries.length) return null;
  return (
    <div className="mb-4 grid gap-2 print:hidden">
      {waiting.length > 0 && (
        <Notice tone="wait">
          {waiting.length === 1
            ? `The order for table ${waiting[0]?.table_label} is saved on this device and not sent yet.`
            : `${waiting.length} orders are saved on this device and not sent yet.`}
        </Notice>
      )}
      {refused.map((entry) => (
        <div key={entry.id} className="grid gap-3 rounded-base bg-late-soft px-4 py-3 text-late" role="alert">
          <p>
            <strong>The order for table {entry.table_label} was not accepted.</strong> {entry.problem}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              look="plain"
              onClick={async () => {
                await outbox.reopen(entry);
                await navigate({ to: '/tables/$id', params: { id: entry.table_id } });
              }}
            >
              Open table {entry.table_label}
            </Button>
            <Button look="danger" onClick={() => outbox.remove(entry.id)}>
              Throw it away
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}

/** Only for people who can act on it. Waiters and cooks never see it. */
function RenewalReminder() {
  const { subscription } = useMe();
  const days = Math.ceil((Date.parse(subscription.current_period_end) - Date.now()) / 86_400_000);
  const text =
    subscription.status === 'restricted'
      ? 'Your plan has ended. Paid features are off until you renew. Your data is safe.'
      : subscription.status === 'past_due'
        ? 'Your payment is overdue. Renew soon to keep all features.'
        : days <= 7 && subscription.status !== 'cancelled'
          ? `Your ${subscription.status === 'trialing' ? 'trial' : 'plan'} ends on ${formatDate(subscription.current_period_end)}.`
          : '';
  return text ? (
    <div className="mb-6 print:hidden">
      <Notice tone="wait">{text}</Notice>
    </div>
  ) : null;
}

export function PageTitle({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-semibold">{title}</h1>
      {action}
    </div>
  );
}

export function Loading({ query }: { query: { error: Error | null; refetch: () => unknown } }) {
  if (!query.error) {
    return (
      <p role="status" className="py-6 text-quiet">
        Loading
      </p>
    );
  }
  return (
    <div className="grid justify-items-start gap-3">
      <Notice tone="late">
        {query.error instanceof RequestError ? query.error.message : 'This could not be loaded.'}
      </Notice>
      <Button look="plain" onClick={() => query.refetch()}>
        Try again
      </Button>
    </div>
  );
}
