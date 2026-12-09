import { Button, formatDate, Notice, RequestError } from '@pos/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Link, Outlet } from '@tanstack/react-router';
import { type ReactNode, useCallback } from 'react';
import { useHeartbeat, useIdleLock, useLive } from './live.ts';
import { leave as endSession, useCan, useMe } from './session.ts';

export function Shell() {
  const me = useMe();
  const can = useCan();
  const client = useQueryClient();
  const live = useLive(me.branches[0]?.id);
  const onDevice = Boolean(me.device);

  const leave = useCallback(async () => {
    await endSession();
    // Nothing of this person's data may remain for the next one.
    client.clear();
    location.assign('/');
  }, [client]);
  useHeartbeat(onDevice);
  useIdleLock(onDevice, leave);

  const links = [
    { to: '/', label: can('tables.operate') ? 'Floor' : 'Sold out', show: true },
    { to: '/menu', label: 'Menu', show: can('menu.manage') },
    { to: '/sold-out', label: 'Sold out', show: can('menu.availability') && can('tables.operate') },
    { to: '/staff', label: 'Staff', show: can('staff.manage') },
    { to: '/history', label: 'History', show: can('reports.view') },
    { to: '/settings', label: 'Settings', show: true },
  ].filter((l) => l.show);

  return (
    <div className="min-h-dvh md:grid md:grid-cols-[13rem_minmax(0,1fr)]">
      <header className="flex flex-col border-line bg-white md:sticky md:top-0 md:h-dvh md:border-r">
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
        <nav className="flex overflow-x-auto border-y border-line md:flex-col md:border-0">
          {links.map((link) => (
            <Link
              key={link.to}
              to={link.to}
              activeOptions={{ exact: link.to === '/' }}
              className="flex min-h-12 items-center whitespace-nowrap border-b-4 border-transparent px-4 font-medium hover:text-brand md:border-b-0 md:border-l-4"
              activeProps={{ className: '!border-brand text-brand bg-brand-soft' }}
            >
              {link.label}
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
      <main className="mx-auto w-full max-w-6xl px-4 py-6 md:px-8">
        {can('subscription.manage') && <RenewalReminder />}
        <Outlet />
      </main>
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
    <div className="mb-6">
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
