import type { AuditEntry } from '@pos/contracts';
import { api, Button, formatTime } from '@pos/ui';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link, Navigate } from '@tanstack/react-router';
import { FloorPage } from './floor.tsx';
import { useCan, useMe } from './session.ts';
import { SETUP_STEPS, useSetup } from './setup-steps.ts';
import { Loading, PageTitle } from './shell.tsx';
import { SoldOutPage } from './sold-out.tsx';

/** Everyone opens on their own work: the floor, the kitchen screen, or what has run out. */
export function HomePage() {
  const can = useCan();
  const me = useMe();
  if (can('kitchen.update') && (!can('tables.operate') || me.device?.kind === 'kds')) return <Navigate to="/kitchen" />;
  if (!can('tables.operate')) return <SoldOutPage />;
  return (
    <>
      {can('settings.manage') && <FirstSteps />}
      <FloorPage />
    </>
  );
}

function FirstSteps() {
  const setup = useSetup().data;
  if (!setup || setup.dismissed) return null;
  const left = setup.steps.filter((step) => !step.done && !step.optional);
  if (!left.length) return null;
  return (
    <section className="mb-8 grid max-w-2xl gap-3">
      <h2 className="text-lg font-semibold">
        {left.length === 1 ? 'One step left to get ready' : `${left.length} steps left to get ready`}
      </h2>
      <ol className="divide-y divide-line border-y border-line bg-white">
        {left.slice(0, 4).map((step) => (
          <li key={step.key}>
            <Link
              to={SETUP_STEPS[step.key].to ?? '/setup'}
              className="flex min-h-14 items-center justify-between gap-4 px-4 hover:bg-brand-soft"
            >
              {SETUP_STEPS[step.key].title}
            </Link>
          </li>
        ))}
      </ol>
      <Link to="/setup" className="justify-self-start font-semibold text-brand underline underline-offset-4">
        See the whole checklist
      </Link>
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
  'tax.added': 'added a tax',
  'tax.changed': 'changed a tax',
  'tax.rate_planned': 'planned a tax rate',
  'tax.rate_withdrawn': 'withdrew a tax rate',
  'station.added': 'added a kitchen station',
  'station.changed': 'changed a kitchen station',
  'station.removed': 'removed a kitchen station',
  'category.added': 'added a menu category',
  'category.changed': 'changed a menu category',
  'category.removed': 'removed a menu category',
  'dish.added': 'added a dish',
  'dish.changed': 'changed a dish',
  'dish.removed': 'removed a dish',
  'dish.sold_out': 'marked a dish sold out',
  'dish.available': 'made a dish available again',
  'menu.imported': 'imported a menu',
  'choice.added': 'added a choice',
  'choice.changed': 'changed a choice',
  'choice.removed': 'removed a choice',
  'tables.added': 'added tables',
  'table.changed': 'changed a table',
  'table.removed': 'removed a table',
  'order.rejected': 'rejected an order',
  'qr.changed': 'changed QR ordering',
  'qr.paused': 'paused QR ordering',
  'qr.resumed': 'ended the pause of QR ordering',
  'qr.replaced': 'replaced the QR code of a table',
  'staff.added': 'added a person',
  'staff.changed': 'changed a person',
  'staff.pin_changed': 'changed a PIN',
  'staff.pin_locked': 'locked a PIN after wrong tries',
  'session.started_with_pin': 'signed in with a PIN',
  'session.started_with_email': 'logged in by email',
  'device.code_created': 'created a device code',
  'device.enrolled': 'connected a device',
  'device.removed': 'removed a device',
  'bill.issued': 'issued a bill',
  'bill.voided': 'voided a bill',
  'bill.printed': 'printed a bill again',
  'payment.recorded': 'took a payment',
  'credit_note.issued': 'gave dishes back with a credit note',
  'refund.recorded': 'handed money back',
  'session.closed_unpaid': 'closed a table without payment',
  'shift.opened': 'opened the cash drawer',
  'shift.cash_moved': 'noted cash taken out or put in',
  'shift.closed': 'closed the cash drawer',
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
                {subject(entry) && `: ${subject(entry)}`}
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

/** Which dish, person or table. A change of the name itself shows the old one here. */
function subject({ before, after }: AuditEntry) {
  const { name, display_name, table, number } = { ...(after ?? {}), ...(before ?? {}) } as Record<string, unknown>;
  return (name ?? display_name ?? table ?? number ?? '') as string;
}
const SUBJECT_KEYS = ['name', 'display_name', 'table', 'number'];

function Differences({ before, after }: { before: unknown; after: unknown }) {
  const old = (before ?? {}) as Record<string, unknown>;
  const now = (after ?? {}) as Record<string, unknown>;
  const changed = [...new Set([...Object.keys(old), ...Object.keys(now)])].filter(
    (key) =>
      !/(^|_)ids?$/.test(key) &&
      JSON.stringify(old[key]) !== JSON.stringify(now[key]) &&
      // Something new or removed: its name is in the sentence, and empty fields say nothing.
      ((before && after) ||
        !(SUBJECT_KEYS.includes(key) || [null, undefined, ''].includes((old[key] ?? now[key]) as null))),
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
