import type { FloorTable, TableStatus } from '@pos/contracts';
import { api, Button, Dialog, Field, Form, formatClock, formatRupees, useAction } from '@pos/ui';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useFloor, useRefresh, useVisitOrders } from './data.ts';
import { elapsed, useNow } from './now.ts';
import { AcceptButton, Decide, DoneButton, OrderLines, orderStatus, SERVICE_LABELS } from './orders.tsx';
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
  const [openId, setOpenId] = useState<string | null>(null);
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
  const open = tables.find((t) => t.id === openId);
  const seated = tables.filter((t) => t.session).length;

  return (
    <>
      <PageTitle
        title="Floor"
        action={
          <p className="text-quiet">
            {seated} of {tables.length} tables seated
          </p>
        }
      />
      <div className="grid gap-6">
        {groups.map((group) => (
          <section key={group.key ?? 'none'} className="grid gap-2">
            {groups.length > 1 && <h2 className="font-semibold">{group.name || 'Other tables'}</h2>}
            <ul className="grid grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] sm:grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2">
              {group.tables.map((table) => (
                <li key={table.id} className="grid content-start">
                  <Tile table={table} now={now} onOpen={() => setOpenId(table.id)} />
                  {table.waiting && can('orders.approve') && (
                    <AcceptButton
                      ids={table.waiting.order_ids}
                      label={`Accept ${formatRupees(table.waiting.total_paise)}`}
                      className="rounded-t-none !px-1"
                    />
                  )}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      {open && (
        <Dialog title={`Table ${open.label}`} onClose={() => setOpenId(null)}>
          {open.requests.length > 0 && (
            <div className="mb-5 grid gap-2">
              {open.requests.map(({ id, kind }) => (
                <DoneButton
                  key={id}
                  id={id}
                  label={`${SERVICE_LABELS[kind]}: done`}
                  className="!border-wait !bg-wait-soft text-wait"
                />
              ))}
            </div>
          )}
          {open.session ? (
            <Visit table={open} now={now} onDone={() => setOpenId(null)} />
          ) : (
            <Empty table={open} onDone={() => setOpenId(null)} />
          )}
        </Dialog>
      )}
    </>
  );
}

const guestsText = (count?: number | null) => (count ? `${count} ${count === 1 ? 'guest' : 'guests'}` : '');

/** Someone at this table waits for a person. Says which of the things is the most urgent. */
const callOf = (table: FloorTable) =>
  table.waiting ? 'New order' : table.requests.map((r) => SERVICE_LABELS[r.kind]).join(', ');

function Tile({ table, now, onOpen }: { table: FloorTable; now: number; onOpen: () => void }) {
  const call = callOf(table);
  const total = table.session?.total_paise;
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={[`Table ${table.label}`, STATUS[table.status], guestsText(table.session?.guest_count), call]
        .filter(Boolean)
        .join(', ')}
      className={`flex min-h-24 w-full flex-col justify-between rounded-base border p-3 sm:min-h-28 text-left ${
        call ? LOOK.billing : LOOK[table.status]
      } ${table.waiting ? 'rounded-b-none' : ''}`}
    >
      <span className="flex items-start justify-between gap-2">
        <span className={`text-3xl leading-none font-semibold ${table.status === 'available' ? 'text-ink' : ''}`}>
          {table.label}
        </span>
        {table.session && <span className="tabular-nums">{elapsed(table.session.opened_at, now)}</span>}
      </span>
      <span className="flex items-end justify-between gap-2">
        {call ? (
          <strong>{call}</strong>
        ) : table.status === 'occupied' ? (
          // The colour and the time say that someone sits here.
          <span className="font-semibold">{guestsText(table.session?.guest_count) || STATUS.occupied}</span>
        ) : (
          <span className={table.status === 'available' ? '' : 'font-semibold'}>{STATUS[table.status]}</span>
        )}
        {table.status === 'available' && !call && <span className="text-sm">{table.seats} seats</span>}
        {Boolean(total) && !call && <span className="tabular-nums">{formatRupees(total ?? 0)}</span>}
      </span>
    </button>
  );
}

const MANUAL = { available: 'none', reserved: 'reserved', cleaning: 'cleaning', blocked: 'blocked' } as const;

function Empty({ table, onDone }: { table: FloorTable; onDone: () => void }) {
  const refresh = useRefresh('floor');
  const { run, busy, error } = useAction();
  const [many, setMany] = useState(false);
  const seat = async (guest_count: number | null) => {
    await api.post(`/tables/${table.id}/sessions`, { guest_count });
    await refresh();
    onDone();
  };
  return (
    <div className="grid gap-5">
      <section className="grid gap-2">
        <h3 className="font-medium">Seat guests. How many?</h3>
        {many ? (
          <Form submit="Seat guests" onSubmit={({ guest_count }) => seat(Number(guest_count) || null)}>
            <Field label="Guests" name="guest_count" inputMode="numeric" maxLength={3} autoFocus />
          </Form>
        ) : (
          <div className="grid grid-cols-5 gap-2">
            {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((count) => (
              <Button
                key={count}
                look="plain"
                className="text-xl"
                aria-label={count === 1 ? '1 guest' : `${count} guests`}
                disabled={busy}
                onClick={() => run(() => seat(count))}
              >
                {count}
              </Button>
            ))}
            <Button look="plain" className="!px-1" onClick={() => setMany(true)}>
              10+
            </Button>
          </div>
        )}
      </section>
      <section className="grid gap-2 border-t border-line pt-4">
        <h3 className="font-medium">Or mark the table as</h3>
        <div className="flex flex-wrap gap-2">
          {(Object.keys(MANUAL) as (keyof typeof MANUAL)[])
            .filter((status) => status !== table.status)
            .map((status) => (
              <Button
                key={status}
                look="plain"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await api.put(`/tables/${table.id}/manual-status`, { status: MANUAL[status] });
                    await refresh();
                    onDone();
                  })
                }
              >
                {STATUS[status]}
              </Button>
            ))}
        </div>
      </section>
      {error}
    </div>
  );
}

function Visit({ table, now, onDone }: { table: FloorTable; now: number; onDone: () => void }) {
  const refresh = useRefresh('floor');
  const { run, busy, error } = useAction();
  const { session } = table;
  if (!session) return null;
  const guests = session.guest_count ?? 0; // unknown after a scan
  const change = (guest_count: number) =>
    run(async () => {
      await api.patch(`/sessions/${session.id}`, { guest_count });
      await refresh();
    });
  return (
    <div className="grid gap-5">
      <p className="text-quiet">
        Seated at {formatClock(session.opened_at)}, for {elapsed(session.opened_at, now)} h
      </p>
      <VisitOrders visitId={session.id} total={session.total_paise} />
      <div className="flex items-center gap-3">
        <span className="font-medium">Guests</span>
        <Button
          look="plain"
          aria-label="One guest less"
          disabled={busy || guests <= 1}
          onClick={() => change(guests - 1)}
        >
          −
        </Button>
        <output className="min-w-8 text-center text-xl font-semibold tabular-nums">{guests || '?'}</output>
        <Button look="plain" aria-label="One guest more" disabled={busy} onClick={() => change(guests + 1)}>
          +
        </Button>
      </div>
      {error}
      <Button
        className="justify-self-start"
        disabled={busy}
        onClick={() =>
          run(async () => {
            await api.post(`/sessions/${session.id}/close`);
            await refresh();
            onDone();
          })
        }
      >
        Guests left, free table {table.label}
      </Button>
    </div>
  );
}

function VisitOrders({ visitId, total }: { visitId: string; total: number }) {
  const { data: orders } = useVisitOrders(visitId);
  if (!orders?.length) return null;
  return (
    <section className="grid gap-4">
      {orders.map((order) => (
        <div key={order.id} className="grid gap-2 border-t border-line pt-3">
          <h3 className="flex justify-between gap-4 text-sm">
            <span className={order.status === 'pending_approval' ? 'font-semibold text-wait' : 'text-quiet'}>
              {orderStatus(order)}
            </span>
            <span className="text-quiet">
              Order {order.order_no}, {formatClock(order.placed_at)}
            </span>
          </h3>
          <div className={order.status === 'rejected' ? 'text-quiet line-through' : ''}>
            <OrderLines order={order} />
          </div>
          {order.status === 'pending_approval' && <Decide order={order} />}
        </div>
      ))}
      <p className="flex justify-between gap-4 border-t-2 border-ink pt-2 text-lg font-semibold">
        <span>Accepted so far</span>
        <span className="tabular-nums">{formatRupees(total)}</span>
      </p>
    </section>
  );
}
