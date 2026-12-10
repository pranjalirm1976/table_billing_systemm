// One table: what the party has, and what the waiter adds. On a phone this is two steps,
// dishes and then the review; on a till both sit side by side. docs/architecture/06, 6.2.

import type { Dish, Floor, FloorTable, Menu, ModifierGroup, StaffOrder } from '@pos/contracts';
import { isAvailable } from '@pos/contracts/values';
import {
  api,
  Button,
  type ChoiceDish,
  Dialog,
  DishChoices,
  FoodMark,
  formatClock,
  formatRupees,
  hasChoices,
  Notice,
  newKey,
  useAction,
  useDishChoices,
} from '@pos/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { ChangeDue, Settle } from './billing.tsx';
import { useFloor, useMenu, usePopular, useRefresh, useVisitOrders } from './data.ts';
import { type DraftLine, useDraft } from './draft.ts';
import { elapsed, useNow } from './now.ts';
import { Decide, DoneButton, orderStatus, PREP_LABELS, SERVICE_LABELS } from './orders.tsx';
import { type SendResult, sendOrder } from './outbox.ts';
import { Quantity } from './quantity.tsx';
import { useCan, useMe } from './session.ts';
import { Loading } from './shell.tsx';
import { CancelDialog, JoinDialog, MoveDialog } from './table-actions.tsx';

export function TablePage() {
  const { id = '' } = useParams({ strict: false }) as { id?: string };
  const floor = useFloor();
  const menu = useMenu();
  if (!floor.data) return <Loading query={floor} />;
  if (!menu.data) return <Loading query={menu} />;
  const table = floor.data.tables.find((t) => t.id === id);
  if (!table) {
    return (
      <div className="grid justify-items-start gap-3">
        <p>This table no longer exists.</p>
        <BackLink />
      </div>
    );
  }
  return <TableScreen key={table.id} table={table} floor={floor.data} menu={menu.data} />;
}

const BackLink = () => (
  <Link to="/" className="flex min-h-12 items-center font-semibold text-brand">
    ← Floor
  </Link>
);

/** Everything one tap away needs the dish, its size and its choices together. */
type MenuIndex = {
  dishes: Dish[];
  groups: Map<string, ModifierGroup>;
  byVariant: Map<string, { dish: Dish; variant: Dish['variants'][number] }>;
};

function indexMenu(menu: Menu): MenuIndex {
  return {
    dishes: menu.dishes,
    groups: new Map(menu.modifier_groups.map((g) => [g.id, g])),
    byVariant: new Map(menu.dishes.flatMap((dish) => dish.variants.map((v) => [v.id, { dish, variant: v }] as const))),
  };
}

const choiceDish = (dish: Dish, index: MenuIndex): ChoiceDish => ({
  variants: dish.variants,
  choices: dish.modifier_group_ids.flatMap((id) => index.groups.get(id) ?? []),
});

function linePrice(line: DraftLine, index: MenuIndex) {
  const found = index.byVariant.get(line.variant_id);
  if (!found) return 0;
  const options = choiceDish(found.dish, index).choices.flatMap((g) => g.options);
  const extra = line.option_ids.reduce((sum, id) => sum + (options.find((o) => o.id === id)?.price_paise ?? 0), 0);
  return line.quantity * (found.variant.price_paise + extra);
}

function TableScreen({ table, floor, menu }: { table: FloorTable; floor: Floor; menu: Menu }) {
  const index = useMemo(() => indexMenu(menu), [menu]);
  const draft = useDraft(table.id);
  const [tab, setTab] = useState<'dishes' | 'table'>(() =>
    table.waiting || table.requests.length || (table.session && !draft.draft.lines.length) ? 'table' : 'dishes',
  );
  const [choosing, setChoosing] = useState<Dish | null>(null);
  const [change, setChange] = useState<number | null>(null);
  const can = useCan();
  const together = floor.tables.filter((t) => t.session && t.session.id === table.session?.id);
  const title = together.length > 1 ? `Tables ${together.map((t) => t.label).join(' + ')}` : `Table ${table.label}`;
  const count = draft.draft.lines.reduce((sum, l) => sum + l.quantity, 0);
  const newTotal = draft.draft.lines.reduce((sum, l) => sum + linePrice(l, index), 0);

  const add = (dish: Dish) => {
    const only = dish.variants[0];
    if (hasChoices(choiceDish(dish, index)) || !only) setChoosing(dish);
    else draft.add({ variant_id: only.id, option_ids: [] });
  };

  return (
    <div className="grid gap-4 pb-24 lg:pb-0">
      <header className="flex flex-wrap items-center justify-between gap-x-4">
        <div className="flex items-center gap-4">
          <BackLink />
          <h1 className="text-2xl font-semibold">{title}</h1>
        </div>
        <TableStatusLine table={table} />
      </header>
      {can('orders.create') && (
        <div role="tablist" className="grid grid-cols-2 border-b border-line lg:hidden">
          {(['dishes', 'table'] as const).map((name) => (
            <button
              key={name}
              type="button"
              role="tab"
              aria-selected={tab === name}
              onClick={() => setTab(name)}
              className={`min-h-12 border-b-4 font-semibold ${tab === name ? 'border-brand text-brand' : 'border-transparent text-quiet'}`}
            >
              {name === 'dishes' ? 'Dishes' : count ? `Table · ${count} new` : 'Table'}
            </button>
          ))}
        </div>
      )}
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_26rem]">
        {can('orders.create') && (
          <section aria-label="Dishes" className={`grid gap-4 ${tab === 'dishes' ? '' : 'max-lg:hidden'}`}>
            {!table.session && can('tables.operate') && (
              <div className="lg:hidden">
                <Seat table={table} compact />
              </div>
            )}
            <DishPicker menu={menu} index={index} counts={countsOf(draft.draft.lines, index)} onAdd={add} />
          </section>
        )}
        <aside
          aria-label={title}
          className={`grid gap-5 ${tab === 'table' || !can('orders.create') ? '' : 'max-lg:hidden'}`}
        >
          <PartyPanel table={table} together={together} />
          {can('orders.create') && (
            <NewDishes table={table} index={index} draft={draft} total={newTotal} onMore={() => setTab('dishes')} />
          )}
          {change !== null && <ChangeDue paise={change} onDone={() => setChange(null)} />}
          {table.session && (
            <Settle
              visitId={table.session.id}
              label={together.map((t) => t.label).join(' + ')}
              waiting={Boolean(table.waiting)}
              onChange={setChange}
            />
          )}
          {table.session && can('tables.operate') && <PartyActions table={table} floor={floor} together={together} />}
        </aside>
      </div>
      {count > 0 && tab === 'dishes' && (
        <div className="fixed inset-x-0 bottom-0 z-10 border-t border-line bg-white px-4 py-3 lg:hidden">
          <Button className="w-full tabular-nums" onClick={() => setTab('table')}>
            Review {count} new · {formatRupees(newTotal)}
          </Button>
        </div>
      )}
      {choosing && (
        <ChoiceDialog
          dish={choosing}
          choices={choiceDish(choosing, index)}
          onAdd={(choice, quantity) => draft.add(choice, quantity)}
          onClose={() => setChoosing(null)}
        />
      )}
    </div>
  );
}

const countsOf = (lines: DraftLine[], index: MenuIndex) => {
  const counts = new Map<string, number>();
  for (const line of lines) {
    const dish = index.byVariant.get(line.variant_id)?.dish;
    if (dish) counts.set(dish.id, (counts.get(dish.id) ?? 0) + line.quantity);
  }
  return counts;
};

function TableStatusLine({ table }: { table: FloorTable }) {
  const now = useNow();
  if (!table.session) return <p className="text-quiet">Free, {table.seats} seats</p>;
  return (
    <p className="text-quiet tabular-nums">
      Seated {formatClock(table.session.opened_at)}, {elapsed(table.session.opened_at, now)} h
    </p>
  );
}

// ── Choosing dishes ─────────────────────────────────────────────────────────

const POPULAR = 'popular';

function DishPicker({
  menu,
  index,
  counts,
  onAdd,
}: {
  menu: Menu;
  index: MenuIndex;
  counts: Map<string, number>;
  onAdd: (dish: Dish) => void;
}) {
  const popular = usePopular();
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<string>(POPULAR);
  const input = useRef<HTMLInputElement>(null);
  // A till has a keyboard: typing starts at once. A phone would open its keyboard over the menu.
  useEffect(() => {
    if (matchMedia('(pointer: fine)').matches) input.current?.focus();
  }, []);

  const popularDishes = (popular.data ?? []).flatMap((id) => menu.dishes.find((d) => d.id === id) ?? []);
  const shownCategory = category === POPULAR && !popularDishes.length ? (menu.categories[0]?.id ?? '') : category;
  const term = search.trim().toLowerCase();
  const found = term
    ? menu.dishes.filter(
        (d) => d.short_code?.toLowerCase() === term || [d.name, d.name_hi].some((n) => n?.toLowerCase().includes(term)),
      )
    : shownCategory === POPULAR
      ? popularDishes
      : menu.dishes.filter((d) => d.category_id === shownCategory);

  // Code and Enter adds that dish; so does Enter when only one dish is left.
  const pickByKeyboard = () => {
    const exact = menu.dishes.find((d) => d.short_code && d.short_code.toLowerCase() === term);
    const one = exact ?? (found.length === 1 ? found[0] : undefined);
    if (one && isAvailable(one)) {
      onAdd(one);
      setSearch('');
    }
  };

  return (
    <div className="grid gap-3">
      <input
        ref={input}
        type="search"
        aria-label="Search dishes or type a code"
        placeholder="Search or type a code"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        onKeyDown={(event) => event.key === 'Enter' && pickByKeyboard()}
        className="min-h-12 w-full rounded-base border border-line bg-white px-3"
      />
      {!term && (
        <nav aria-label="Categories" className="-mx-4 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none]">
          {[
            ...(popularDishes.length ? [{ id: POPULAR, name: 'Popular' }] : []),
            ...menu.categories.filter((c) => menu.dishes.some((d) => d.category_id === c.id)),
          ].map((c) => (
            <button
              key={c.id}
              type="button"
              aria-pressed={shownCategory === c.id}
              onClick={() => setCategory(c.id)}
              className={`min-h-11 shrink-0 rounded-base border px-3 font-medium ${
                shownCategory === c.id ? 'border-ink bg-ink text-white' : 'border-line bg-white'
              }`}
            >
              {c.name}
            </button>
          ))}
        </nav>
      )}
      <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4">
        {found.map((dish) => (
          <li key={dish.id}>
            <DishButton dish={dish} count={counts.get(dish.id) ?? 0} onAdd={() => onAdd(dish)} index={index} />
          </li>
        ))}
      </ul>
      {!found.length && (
        <p className="py-4 text-quiet">{term ? 'No dish matches. Try another word or code.' : 'No dishes here yet.'}</p>
      )}
    </div>
  );
}

function DishButton({ dish, count, onAdd, index }: { dish: Dish; count: number; onAdd: () => void; index: MenuIndex }) {
  const available = isAvailable(dish);
  const prices = dish.variants.map((v) => v.price_paise);
  const lowest = Math.min(...prices);
  const choices = hasChoices(choiceDish(dish, index));
  return (
    <button
      type="button"
      disabled={!available}
      onClick={onAdd}
      className={`relative flex min-h-20 w-full flex-col justify-between gap-2 rounded-base border p-3 text-left disabled:bg-surface disabled:text-quiet ${
        count ? 'border-brand bg-brand-soft' : 'border-line bg-white'
      }`}
    >
      {/* Said and clicked by voice by this name; the tile below is the same, drawn. */}
      <span className="sr-only">
        {`${dish.name}${count ? `, ${count} added` : ''}${available ? `, ${formatRupees(lowest)}` : ', sold out'}`}
      </span>
      <span aria-hidden="true" className="flex items-start gap-2 leading-snug font-medium">
        <span className="flex h-[1.375em] items-center">
          <FoodMark type={dish.food_type} />
        </span>
        <span className="min-w-0 grow break-words">{dish.name}</span>
        {count > 0 && (
          <span className="min-w-7 rounded-base bg-brand px-1.5 text-center font-semibold text-white tabular-nums">
            {count}
          </span>
        )}
      </span>
      <span aria-hidden="true" className="flex items-end justify-between gap-2 text-sm">
        <span className="tabular-nums">
          {available
            ? `${choices && prices.some((p) => p !== lowest) ? 'from ' : ''}${formatRupees(lowest)}`
            : 'Sold out'}
        </span>
        {dish.short_code && <span className="text-quiet">{dish.short_code}</span>}
      </span>
    </button>
  );
}

function ChoiceDialog({
  dish,
  choices,
  onAdd,
  onClose,
}: {
  dish: Dish;
  choices: ChoiceDish;
  onAdd: (choice: { variant_id: string; option_ids: string[] }, quantity: number) => void;
  onClose: () => void;
}) {
  const state = useDishChoices(choices);
  const [quantity, setQuantity] = useState(1);
  return (
    <Dialog title={dish.name} onClose={onClose}>
      <div className="max-h-[60dvh] overflow-y-auto">
        <DishChoices dish={choices} state={state} />
      </div>
      <div className="mt-2 flex gap-3">
        <Quantity name={dish.name} value={quantity} min={1} onChange={setQuantity} />
        <Button
          className="grow tabular-nums"
          onClick={() => {
            const chosen = state.take();
            if (!chosen) return;
            onAdd(chosen, quantity);
            onClose();
          }}
        >
          {state.variant ? `Add for ${formatRupees(state.each * quantity)}` : 'Add'}
        </Button>
      </div>
    </Dialog>
  );
}

// ── The new dishes ──────────────────────────────────────────────────────────

function NewDishes({
  table,
  index,
  draft,
  total,
  onMore,
}: {
  table: FloorTable;
  index: MenuIndex;
  draft: ReturnType<typeof useDraft>;
  total: number;
  onMore: () => void;
}) {
  const client = useQueryClient();
  const me = useMe();
  const [result, setResult] = useState<SendResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const { lines } = draft.draft;
  const count = lines.reduce((sum, l) => sum + l.quantity, 0);

  const send = async () => {
    if (busy || !lines.length) return;
    setBusy(true);
    try {
      setResult(
        await sendOrder(
          {
            id: newKey(),
            table_id: table.id,
            table_label: table.label,
            session_id: table.session?.id ?? null,
            guest_count: draft.draft.guest_count,
            lines,
            taken_at: Date.now(),
            taken_by: me.staff.id,
          },
          client,
        ),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="New dishes" className="grid gap-3 border-t-2 border-ink pt-3">
      <h2 className="flex items-baseline justify-between gap-3">
        <span className="text-lg font-semibold">New</span>
        <Button look="link" className="lg:hidden" onClick={onMore}>
          Add dishes
        </Button>
      </h2>
      {result && !lines.length && <SendNotice result={result} />}
      {result && lines.length > 0 && !result.sent && !result.queued && <Notice tone="late">{result.message}</Notice>}
      {lines.length ? (
        <ul className="grid gap-3">
          {lines.map((line) => {
            const found = index.byVariant.get(line.variant_id);
            const options = found ? choiceDish(found.dish, index).choices.flatMap((g) => g.options) : [];
            const detail = [
              found && found.dish.variants.length > 1 ? found.variant.name : null,
              ...line.option_ids.map((id) => options.find((o) => o.id === id)?.name),
            ].filter(Boolean);
            const name = found?.dish.name ?? 'A dish no longer on the menu';
            return (
              <li key={line.key} className="grid gap-2">
                <div className="flex items-center gap-3">
                  <span className="min-w-0 grow">
                    <span className="font-medium">{name}</span>
                    {detail.length > 0 && <span className="text-quiet"> {detail.join(', ')}</span>}
                    <span className="block text-sm text-quiet tabular-nums">
                      {formatRupees(linePrice(line, index))}
                    </span>
                  </span>
                  <Quantity
                    name={name}
                    value={line.quantity}
                    onChange={(quantity) => draft.update(line.key, { quantity })}
                  />
                </div>
                {line.instructions && noteFor !== line.key && (
                  <button type="button" className="text-left font-semibold" onClick={() => setNoteFor(line.key)}>
                    {line.instructions}
                  </button>
                )}
                {noteFor === line.key ? (
                  <NoteField
                    value={line.instructions ?? ''}
                    onDone={(instructions) => {
                      draft.update(line.key, { instructions: instructions || null });
                      setNoteFor(null);
                    }}
                  />
                ) : (
                  !line.instructions && (
                    <Button
                      look="link"
                      className="justify-self-start !min-h-8 text-sm"
                      onClick={() => setNoteFor(line.key)}
                    >
                      Add a note for the kitchen
                    </Button>
                  )
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        !result && <p className="text-quiet">Tap dishes to add them here.</p>
      )}
      {lines.length > 0 && (
        <div className="grid gap-2">
          <Button disabled={busy} className="tabular-nums" onClick={send}>
            Send {count} {count === 1 ? 'dish' : 'dishes'} · {formatRupees(total)}
          </Button>
          <Button look="link" className="justify-self-start text-sm" onClick={draft.clear}>
            Remove all new dishes
          </Button>
        </div>
      )}
    </section>
  );
}

function NoteField({ value, onDone }: { value: string; onDone: (value: string) => void }) {
  const [text, setText] = useState(value);
  return (
    <form
      className="flex gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        onDone(text.trim());
      }}
    >
      <input
        aria-label="Note for the kitchen"
        value={text}
        maxLength={200}
        autoFocus
        onChange={(event) => setText(event.target.value)}
        placeholder="Less spicy, no onion…"
        className="min-h-12 min-w-0 grow rounded-base border border-line px-3"
      />
      <Button type="submit" look="plain">
        Done
      </Button>
    </form>
  );
}

function SendNotice({ result }: { result: SendResult }) {
  if (result.sent) return <Notice>Sent to the kitchen.</Notice>;
  return <Notice tone={result.queued ? 'wait' : 'late'}>{result.message}</Notice>;
}

// ── The party ───────────────────────────────────────────────────────────────

function PartyPanel({ table, together }: { table: FloorTable; together: FloorTable[] }) {
  const requests = together.flatMap((t) => t.requests);
  return (
    <>
      {requests.length > 0 && (
        <div className="grid gap-2">
          {requests.map(({ id, kind }) => (
            <DoneButton
              key={id}
              id={id}
              label={`${SERVICE_LABELS[kind]}: done`}
              className="!border-wait !bg-wait-soft text-wait"
            />
          ))}
        </div>
      )}
      {table.session ? <Party table={table} /> : <Seat table={table} />}
    </>
  );
}

const MANUAL = { none: 'Free', reserved: 'Reserved', cleaning: 'Cleaning', blocked: 'Not in use' } as const;

/** `compact`: only the guest count, above the dishes on a phone. */
function Seat({ table, compact = false }: { table: FloorTable; compact?: boolean }) {
  const refresh = useRefresh('floor');
  const { run, busy, error } = useAction();
  const [many, setMany] = useState('');
  const can = useCan();
  if (!can('tables.operate')) return <p className="text-quiet">Nobody sits here.</p>;
  const seat = (guest_count: number) =>
    run(async () => {
      await api.post(`/tables/${table.id}/sessions`, { guest_count });
      await refresh();
    });
  const current = table.status === 'available' ? 'none' : table.status;
  return (
    <section className="grid gap-3">
      <h2 className="font-semibold">How many guests?</h2>
      <div className="grid grid-cols-5 gap-2">
        {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((count) => (
          <Button
            key={count}
            look="plain"
            className="text-xl"
            aria-label={count === 1 ? 'Seat 1 guest' : `Seat ${count} guests`}
            disabled={busy}
            onClick={() => seat(count)}
          >
            {count}
          </Button>
        ))}
        <input
          aria-label="More guests"
          inputMode="numeric"
          placeholder="10+"
          value={many}
          onChange={(event) => setMany(event.target.value.replace(/\D/g, '').slice(0, 3))}
          onKeyDown={(event) => event.key === 'Enter' && Number(many) > 0 && seat(Number(many))}
          className="min-h-12 w-full min-w-0 rounded-base border border-line text-center text-lg"
        />
      </div>
      {error}
      <div className={`flex flex-wrap items-center gap-2 border-t border-line pt-3 ${compact ? 'hidden' : ''}`}>
        <span className="text-quiet">Mark as</span>
        {(Object.keys(MANUAL) as (keyof typeof MANUAL)[])
          .filter((status) => status !== current)
          .map((status) => (
            <Button
              key={status}
              look="plain"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await api.put(`/tables/${table.id}/manual-status`, { status });
                  await refresh();
                })
              }
            >
              {MANUAL[status]}
            </Button>
          ))}
      </div>
    </section>
  );
}

function Party({ table }: { table: FloorTable }) {
  const session = table.session;
  const refresh = useRefresh('floor');
  const { run, error } = useAction();
  const can = useCan();
  if (!session) return null;
  const guests = session.guest_count ?? 0; // unknown after a scan, or an order without seating
  const change = (guest_count: number) =>
    run(async () => {
      await api.patch(`/sessions/${session.id}`, { guest_count });
      await refresh();
    });
  return (
    <section className="grid gap-4">
      {can('tables.operate') && (
        <div className="flex items-center gap-3">
          <span className="font-medium">Guests</span>
          <Quantity
            name="guest"
            value={guests}
            min={guests ? 1 : 0}
            max={200}
            unknown={!guests}
            onChange={(n) => n > 0 && change(n)}
          />
        </div>
      )}
      <PartyOrders visitId={session.id} total={session.total_paise} />
      {error}
    </section>
  );
}

/** Last on the panel: rarer than sending dishes, and none of them is undone by a stray tap. */
function PartyActions({ table, floor, together }: { table: FloorTable; floor: Floor; together: FloorTable[] }) {
  const session = table.session;
  const refresh = useRefresh('floor');
  const { run, busy, error } = useAction();
  const [dialog, setDialog] = useState<null | 'move' | 'join'>(null);
  if (!session) return null;
  return (
    <section aria-label="Table actions" className="grid gap-2 border-t border-line pt-3">
      <div className="flex flex-wrap gap-2">
        <Button look="plain" onClick={() => setDialog('move')}>
          Move to another table
        </Button>
        <Button look="plain" onClick={() => setDialog('join')}>
          Join another table
        </Button>
      </div>
      {together.length > 1 &&
        together.map((t) => (
          <Button
            key={t.id}
            look="link"
            className="justify-self-start"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await api.post(`/sessions/${session.id}/release`, { table_id: t.id });
                await refresh();
              })
            }
          >
            Free table {t.label} only
          </Button>
        ))}
      {error}
      {dialog === 'move' && <MoveDialog table={table} floor={floor} onClose={() => setDialog(null)} />}
      {dialog === 'join' && <JoinDialog table={table} floor={floor} onClose={() => setDialog(null)} />}
    </section>
  );
}

function PartyOrders({ visitId, total }: { visitId: string; total: number }) {
  const { data: orders } = useVisitOrders(visitId);
  const can = useCan();
  const [cancelling, setCancelling] = useState<{ order: StaffOrder; itemId: string | null } | null>(null);
  if (!orders?.length) return <p className="text-quiet">Nothing ordered yet.</p>;
  const mayCancel = can('orders.cancel_new');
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
          <ul className={`grid gap-1 ${order.status === 'rejected' ? 'text-quiet line-through' : ''}`}>
            {order.items.map((item) => (
              <li key={item.id} className="grid gap-0.5">
                <div className="flex items-start justify-between gap-3">
                  <ItemText item={item} />
                  <span className="flex items-center gap-2">
                    {order.status === 'confirmed' && item.quantity > 0 && PREP_LABELS[item.status] && (
                      <span
                        className={`text-sm ${item.status === 'ready' ? 'font-semibold text-brand' : 'text-quiet'}`}
                      >
                        {PREP_LABELS[item.status]}
                      </span>
                    )}
                    <span className="tabular-nums">{formatRupees(item.total_paise)}</span>
                    {mayCancel && order.status === 'confirmed' && item.quantity > 0 && (
                      <Button
                        look="link"
                        className="!min-h-10 text-sm !text-quiet"
                        aria-label={`Cancel ${item.name}`}
                        onClick={() => setCancelling({ order, itemId: item.id })}
                      >
                        Cancel
                      </Button>
                    )}
                  </span>
                </div>
                {item.cancelled && (
                  <p className="pl-8 text-sm text-late">
                    {item.cancelled.quantity} cancelled: {item.cancelled.reason}
                  </p>
                )}
              </li>
            ))}
          </ul>
          {order.status === 'cancelled' && order.status_reason && (
            <p className="text-sm text-late">Order cancelled: {order.status_reason}</p>
          )}
          {order.status === 'pending_approval' && <Decide order={order} />}
        </div>
      ))}
      <p className="flex justify-between gap-4 border-t-2 border-ink pt-2 text-lg font-semibold">
        <span>Running total</span>
        <span className="tabular-nums">{formatRupees(total)}</span>
      </p>
      {cancelling && (
        <CancelDialog order={cancelling.order} itemId={cancelling.itemId} onClose={() => setCancelling(null)} />
      )}
    </section>
  );
}

export function ItemText({ item }: { item: StaffOrder['items'][number] }): ReactNode {
  return (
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
      </span>
    </span>
  );
}
