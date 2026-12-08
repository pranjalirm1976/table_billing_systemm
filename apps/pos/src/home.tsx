import type { AuditEntry, Device, StaffMember } from '@pos/contracts';
import { api, Button, formatTime } from '@pos/ui';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCan, useMe } from './session.ts';
import { Loading, PageTitle } from './shell.tsx';

export function HomePage() {
  const me = useMe();
  const can = useCan();
  return (
    <>
      <PageTitle title={`Hello ${me.staff.display_name}`} />
      {can('settings.manage') ? <FirstSteps /> : <p className="text-quiet">Tables appear here once they are set up.</p>}
    </>
  );
}

function FirstSteps() {
  const me = useMe();
  const branch = me.branches[0];
  const staff = useQuery({ queryKey: ['staff'], queryFn: () => api.get<{ staff: StaffMember[] }>('/staff') });
  const devices = useQuery({ queryKey: ['devices'], queryFn: () => api.get<{ devices: Device[] }>('/devices') });
  if (!staff.data || !devices.data) return <Loading query={staff.error ? staff : devices} />;

  const steps = [
    { done: Boolean(branch?.address && branch.phone), text: 'Enter your address and phone number', to: '/settings' },
    { done: Boolean(branch?.fssai_number), text: 'Enter your FSSAI licence number', to: '/settings' },
    { done: staff.data.staff.length > 1, text: 'Add the people who work with you', to: '/staff' },
    { done: devices.data.devices.length > 0, text: 'Connect your till or a waiter phone', to: '/settings' },
  ];
  const left = steps.filter((s) => !s.done).length;
  return (
    <section className="grid max-w-2xl gap-3">
      <h2 className="text-lg font-semibold">{left ? `${left} steps to get ready` : 'You are ready'}</h2>
      <ol className="divide-y divide-line border-y border-line bg-white">
        {steps.map((step) => (
          <li key={step.text}>
            <Link to={step.to} className="flex min-h-14 items-center justify-between gap-4 px-4 hover:bg-brand-soft">
              <span className={step.done ? 'text-quiet' : 'font-medium'}>{step.text}</span>
              <span className={step.done ? 'text-brand' : 'text-quiet'}>{step.done ? 'Done' : 'To do'}</span>
            </Link>
          </li>
        ))}
      </ol>
    </section>
  );
}

const ACTIONS: Record<string, string> = {
  'restaurant.created': 'created the restaurant',
  'restaurant.changed': 'changed the restaurant details',
  'restaurant.suspended': 'suspended the restaurant',
  'restaurant.reactivated': 'reactivated the restaurant',
  'branch.changed': 'changed the branch details',
  'tax_registration.changed': 'changed the GST details',
  'subscription.changed': 'changed the plan',
  'staff.added': 'added a person',
  'staff.changed': 'changed a person',
  'staff.pin_changed': 'changed a PIN',
  'staff.pin_locked': 'locked a PIN after wrong tries',
  'session.started_with_pin': 'signed in with a PIN',
  'session.started_with_email': 'logged in by email',
  'device.code_created': 'created a device code',
  'device.enrolled': 'connected a device',
  'device.removed': 'removed a device',
};
const ACTORS: Record<string, string> = { system: 'System', platform: 'Support team', guest: 'Guest' };

export function HistoryPage() {
  const query = useInfiniteQuery({
    queryKey: ['audit-logs'],
    queryFn: ({ pageParam }) =>
      api.get<{ entries: AuditEntry[] }>(`/audit-logs?limit=50${pageParam ? `&before=${pageParam}` : ''}`),
    initialPageParam: '',
    getNextPageParam: (page) => (page.entries.length === 50 ? page.entries.at(-1)?.id : undefined),
  });
  if (!query.data) return <Loading query={query} />;
  return (
    <>
      <PageTitle title="History" />
      <ol className="divide-y divide-line border-y border-line bg-white">
        {query.data.pages
          .flatMap((page) => page.entries)
          .map((entry) => (
            <li key={entry.id} className="grid gap-x-6 px-4 py-3 sm:grid-cols-[9rem_minmax(0,1fr)]">
              <time dateTime={entry.created_at} className="text-sm text-quiet">
                {formatTime(entry.created_at)}
              </time>
              <div>
                <strong>{entry.actor_name ?? ACTORS[entry.actor_type] ?? 'Someone'}</strong>{' '}
                {ACTIONS[entry.action] ?? entry.action}
                {entry.reason && `: ${entry.reason}`}
                <Differences before={entry.before} after={entry.after} />
              </div>
            </li>
          ))}
      </ol>
      {query.hasNextPage && (
        <Button look="plain" className="mt-4" disabled={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>
          Show older
        </Button>
      )}
    </>
  );
}

function Differences({ before, after }: { before: unknown; after: unknown }) {
  const old = (before ?? {}) as Record<string, unknown>;
  const now = (after ?? {}) as Record<string, unknown>;
  const changed = [...new Set([...Object.keys(old), ...Object.keys(now)])].filter(
    (key) => !/(^|_)ids?$/.test(key) && JSON.stringify(old[key]) !== JSON.stringify(now[key]),
  );
  if (!changed.length) return null;
  const show = (value: unknown) => (value === null || value === undefined || value === '' ? 'empty' : String(value));
  return (
    <ul className="text-sm text-quiet">
      {changed.map((key) => (
        <li key={key} className="break-words">
          {key.replaceAll('_', ' ')}: {before ? `${show(old[key])} → ` : ''}
          {after ? show(now[key]) : 'removed'}
        </li>
      ))}
    </ul>
  );
}
