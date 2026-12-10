import type { FloorTable, TableStatus } from '@pos/contracts';
import { formatRupees } from '@pos/ui';
import { Link, useNavigate } from '@tanstack/react-router';
import { useFloor } from './data.ts';
import { useDraftTables } from './draft.ts';
import { elapsed, useNow } from './now.ts';
import { AcceptButton, ReadyList, SERVICE_LABELS } from './orders.tsx';
import { useCan } from './session.ts';
import { Loading, PageTitle } from './shell.tsx';

const STATUS: Record<TableStatus, string> = {
  available: 'Free',
  occupied: 'Seated',
  billing: 'Paying',
  reserved: 'Reserved',
  cleaning: 'Cleaning',
  blocked: 'Not in use',
};
// A free table is nearly blank. Colour is kept for tables where someone sits or waits.
const LOOK: Record<TableStatus, string> = {
  available: 'border-line bg-white text-quiet',
  occupied: 'border-brand bg-brand text-white',
  billing: 'border-wait bg-wait-soft text-wait',
  reserved: 'border-brand bg-brand-soft text-brand-dark',
  cleaning: 'border-dashed border-quiet bg-surface text-quiet',
  blocked: 'border-dashed border-line bg-surface text-quiet',
};

export function FloorPage() {
  const can = useCan();
  const query = useFloor();
  const now = useNow();
  const drafts = useDraftTables();
  const navigate = useNavigate();
  if (!query.data) return <Loading query={query} />;
  const { areas, tables } = query.data;

  if (!tables.length) {
    return (
      <>
        <PageTitle title="Floor" />
        <p className="mb-3 text-quiet">There are no tables yet.</p>
        {can('tables.manage') && (
          <Link to="/settings/tables" className="font-semibold text-brand underline underline-offset-4">
            Add tables
          </Link>
        )}
      </>
    );
  }

  const groups = [...areas.map((a) => ({ ...a, key: a.id as string | null })), { key: null, name: '' }]
    .map((area) => ({ ...area, tables: tables.filter((t) => t.area_id === area.key) }))
    .filter((group) => group.tables.length);
  const visits = new Set(tables.flatMap((t) => t.session?.id ?? []));
  // Joined tables: the first one carries the total and the button, the others point to it.
  const leadOf = new Map<string, FloorTable>();
  for (const table of tables) if (table.session && !leadOf.has(table.session.id)) leadOf.set(table.session.id, table);

  return (
    <>
      <PageTitle
        title="Floor"
        action={
          <p className="text-quiet">
            {visits.size} {visits.size === 1 ? 'party' : 'parties'}, {tables.filter((t) => t.session).length} of{' '}
            {tables.length} tables
          </p>
        }
      />
      <ReadyList />
      <div className="grid gap-6">
        {groups.map((group) => (
          <section key={group.key ?? 'none'} className="grid gap-2">
            {groups.length > 1 && <h2 className="font-semibold">{group.name || 'Other tables'}</h2>}
            <ul className="grid grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] sm:grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2">
              {group.tables.map((table) => {
                const lead = table.session ? leadOf.get(table.session.id) : undefined;
                const follower = lead && lead.id !== table.id ? lead : undefined;
                return (
                  <li key={table.id} className="grid content-start">
                    <Tile
                      table={table}
                      now={now}
                      unsent={drafts.has(table.id)}
                      withTable={follower?.label}
                      onOpen={() => navigate({ to: '/tables/$id', params: { id: table.id } })}
                    />
                    {table.waiting && !follower && can('orders.approve') && (
                      <AcceptButton
                        ids={table.waiting.order_ids}
                        label={`Accept ${formatRupees(table.waiting.total_paise)}`}
                        className="rounded-t-none !px-1"
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </>
  );
}

const guestsText = (count?: number | null) => (count ? `${count} ${count === 1 ? 'guest' : 'guests'}` : '');

/** Someone at this table waits for a person. Says which of the things is the most urgent. */
const callOf = (table: FloorTable) =>
  table.waiting ? 'New order' : table.requests.map((r) => SERVICE_LABELS[r.kind]).join(', ');

function Tile({
  table,
  now,
  unsent,
  withTable,
  onOpen,
}: {
  table: FloorTable;
  now: number;
  unsent: boolean;
  /** Joined with this table, which shows the party. */
  withTable?: string;
  onOpen: () => void;
}) {
  const call = withTable ? '' : callOf(table);
  const total = withTable ? 0 : table.session?.total_paise;
  const bottomLeft = call ? (
    <strong>{call}</strong>
  ) : unsent ? (
    <strong>Not sent</strong>
  ) : withTable ? (
    <span className="font-semibold">With table {withTable}</span>
  ) : table.status === 'occupied' ? (
    // The colour and the time say that someone sits here.
    <span className="font-semibold">{guestsText(table.session?.guest_count) || STATUS.occupied}</span>
  ) : (
    <span className={table.status === 'available' ? '' : 'font-semibold'}>{STATUS[table.status]}</span>
  );
  // Said in this order by screen readers; the tile below is the same, drawn.
  const name = [
    `Table ${table.label}`,
    withTable ? `with table ${withTable}` : STATUS[table.status],
    guestsText(table.session?.guest_count),
    call,
    unsent ? 'dishes not sent' : '',
    // Everything the tile shows, so the name alone tells it all.
    table.status === 'available' && !call && !unsent ? `${table.seats} seats` : '',
    table.session && !withTable ? `open ${elapsed(table.session.opened_at, now)}` : '',
    total && !call ? formatRupees(total) : '',
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <button
      type="button"
      onClick={onOpen}
      className={`relative flex min-h-24 w-full flex-col justify-between rounded-base border p-3 sm:min-h-28 text-left ${
        call || unsent ? LOOK.billing : LOOK[table.status]
      } ${table.waiting && !withTable ? 'rounded-b-none' : ''}`}
    >
      <span className="sr-only">{name}</span>
      <span aria-hidden="true" className="flex items-start justify-between gap-2">
        <span
          className={`text-3xl leading-none font-semibold ${table.status === 'available' && !unsent ? 'text-ink' : ''}`}
        >
          {table.label}
        </span>
        {table.session && !withTable && <span className="tabular-nums">{elapsed(table.session.opened_at, now)}</span>}
      </span>
      <span aria-hidden="true" className="flex items-end justify-between gap-2">
        {bottomLeft}
        {table.status === 'available' && !call && !unsent && <span className="text-sm">{table.seats} seats</span>}
        {Boolean(total) && !call && <span className="tabular-nums">{formatRupees(total ?? 0)}</span>}
      </span>
    </button>
  );
}
