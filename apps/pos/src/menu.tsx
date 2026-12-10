import type { Dish, Menu, MenuCategory, ModifierGroup } from '@pos/contracts';
import { isAvailable } from '@pos/contracts/values';
import { api, Button, Dialog, Field, FOOD_LABELS, FoodMark, Form, Select, useAction } from '@pos/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useBranchId, useMenu, useRefresh, useStations, useTaxGroups } from './data.ts';
import { DishForm } from './dish-form.tsx';
import { matches, priceText, TaxSelect, usePricedRows } from './dish-parts.tsx';
import { Loading, PageTitle } from './shell.tsx';

type Open = { kind: 'dish'; dish?: Dish } | { kind: 'category'; category?: MenuCategory } | { kind: 'choices' } | null;

const move = <T,>(list: T[], from: number, to: number) => {
  const next = [...list];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
};

export function MenuPage() {
  const query = useMenu();
  const client = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [sorting, setSorting] = useState(false);
  const [open, setOpen] = useState<Open>(null);
  const sort = useAction();
  if (!query.data) return <Loading query={query} />;
  const { categories, dishes } = query.data;
  const close = () => setOpen(null);

  if (!categories.length) {
    return (
      <>
        <PageTitle title="Menu" />
        <div className="grid max-w-xl justify-items-start gap-4">
          <p>
            If your menu exists as a spreadsheet, import it. Names, prices and sections are recognised, and you check
            everything before it is saved.
          </p>
          <ImportLink primary />
          <p className="text-quiet">Otherwise start with the first category, for example Starters.</p>
          <Button look="plain" onClick={() => setOpen({ kind: 'category' })}>
            Add category
          </Button>
        </div>
        {open?.kind === 'category' && (
          <Dialog title="Add category" onClose={close}>
            <CategoryForm onSaved={close} />
          </Dialog>
        )}
      </>
    );
  }

  const selected = categories.find((c) => c.id === selectedId) ?? categories[0];
  const shown = search
    ? dishes.filter((d) => matches(d, search))
    : dishes.filter((d) => d.category_id === selected?.id);

  /** Moves on screen at once; the server gets the complete new order. */
  const reorder = (kind: 'categories' | 'dishes', ids: string[]) =>
    sort.run(async () => {
      const rank = new Map(ids.map((id, i) => [id, i]));
      client.setQueryData<Menu>(['menu'], (menu) => {
        if (!menu) return menu;
        const sorted = <T extends { id: string }>(list: T[]) =>
          list.toSorted((a, b) => (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1));
        return { ...menu, [kind]: sorted(menu[kind] as { id: string }[]) };
      });
      try {
        await api.put('/menu/sort-order', { kind, ids });
      } finally {
        await client.invalidateQueries({ queryKey: ['menu'] });
      }
    });

  return (
    <>
      <PageTitle
        title="Menu"
        action={
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setOpen({ kind: 'dish' })}>Add dish</Button>
            <Button look="plain" onClick={() => setOpen({ kind: 'choices' })}>
              Choices
            </Button>
            <ImportLink />
          </div>
        }
      />
      <div className="grid gap-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
        <aside className="grid content-start gap-3">
          <input
            type="search"
            aria-label="Search dishes"
            placeholder="Search all dishes"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="min-h-12 w-full rounded-base border border-line bg-white px-3"
          />
          <ul className="flex gap-1 overflow-x-auto lg:grid">
            {categories.map((category, i) => {
              const current = !search && category.id === selected?.id;
              return (
                <li key={category.id} className="flex shrink-0 items-center">
                  <button
                    type="button"
                    aria-current={current || undefined}
                    onClick={() => {
                      setSearch('');
                      setSelectedId(category.id);
                    }}
                    className={`flex min-h-12 flex-1 items-center justify-between gap-3 rounded-base px-3 text-left font-medium ${current ? 'bg-brand-soft text-brand-dark' : 'hover:bg-white'}`}
                  >
                    {category.name}
                    <span className="text-sm text-quiet tabular-nums">
                      {dishes.filter((d) => d.category_id === category.id).length}
                    </span>
                  </button>
                  {sorting && (
                    <Movers
                      name={category.name}
                      index={i}
                      length={categories.length}
                      onMove={(to) =>
                        reorder(
                          'categories',
                          move(categories, i, to).map((c) => c.id),
                        )
                      }
                    />
                  )}
                </li>
              );
            })}
          </ul>
          <div className="flex flex-wrap gap-x-5">
            <Button look="link" onClick={() => setOpen({ kind: 'category' })}>
              Add category
            </Button>
            <Button look="link" onClick={() => setSorting(!sorting)}>
              {sorting ? 'Finish sorting' : 'Change order'}
            </Button>
          </div>
        </aside>

        <section className="grid content-start gap-2">
          <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-4">
            <h2 className="text-lg font-semibold">{search ? `Dishes with "${search}"` : selected?.name}</h2>
            {!search && selected && (
              <span className="flex items-center gap-4">
                {selected.serve_from && (
                  <span className="text-quiet">
                    Served {selected.serve_from} to {selected.serve_until}
                  </span>
                )}
                <Button look="link" onClick={() => setOpen({ kind: 'category', category: selected })}>
                  Edit category
                </Button>
              </span>
            )}
          </div>
          {sort.error}
          {shown.length ? (
            <ul className="divide-y divide-line border-y border-line bg-white">
              {shown.map((dish, i) => (
                <li key={dish.id} className="flex items-center">
                  <button
                    type="button"
                    onClick={() => setOpen({ kind: 'dish', dish })}
                    className="relative flex min-h-14 min-w-0 flex-1 items-center gap-3 px-4 py-2 text-left hover:bg-brand-soft"
                  >
                    {/* The name to say and to click by voice; the row below is the same, drawn. */}
                    <span className="sr-only">
                      {[
                        `Edit ${dish.name}`,
                        FOOD_LABELS[dish.food_type],
                        isAvailable(dish) ? '' : 'sold out',
                        priceText(dish.variants),
                      ]
                        .filter(Boolean)
                        .join(', ')}
                    </span>
                    <span aria-hidden="true" className="contents">
                      <FoodMark type={dish.food_type} />
                      {dish.image_url && (
                        <img src={dish.image_url} alt="" className="h-9 w-12 rounded-base object-cover" />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="font-medium">{dish.name}</span>
                        {dish.short_code && <span className="ml-2 text-sm text-quiet">{dish.short_code}</span>}
                        {!isAvailable(dish) && <span className="ml-2 text-sm font-semibold text-late">Sold out</span>}
                      </span>
                      <span className="max-w-1/2 text-right tabular-nums">{priceText(dish.variants)}</span>
                    </span>
                  </button>
                  {sorting && !search && (
                    <Movers
                      name={dish.name}
                      index={i}
                      length={shown.length}
                      onMove={(to) =>
                        reorder(
                          'dishes',
                          move(shown, i, to).map((d) => d.id),
                        )
                      }
                    />
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-quiet">{search ? 'Nothing matches.' : 'No dishes here yet.'}</p>
          )}
        </section>
      </div>

      {open?.kind === 'dish' && (
        <Dialog title={open.dish ? open.dish.name : 'Add dish'} onClose={close}>
          <DishForm menu={query.data} dish={open.dish} categoryId={selected?.id} onSaved={close} />
        </Dialog>
      )}
      {open?.kind === 'category' && (
        <Dialog title={open.category ? open.category.name : 'Add category'} onClose={close}>
          <CategoryForm
            category={open.category}
            onSaved={(id) => {
              if (id) setSelectedId(id);
              close();
            }}
          />
        </Dialog>
      )}
      {open?.kind === 'choices' && (
        <Dialog title="Choices" onClose={close}>
          <Choices groups={query.data.modifier_groups} />
        </Dialog>
      )}
    </>
  );
}

const ImportLink = ({ primary }: { primary?: boolean }) => (
  <Link
    to="/menu/import"
    className={`flex min-h-12 items-center rounded-base px-4 font-semibold ${primary ? 'bg-brand text-white hover:bg-brand-dark' : 'border border-line bg-white hover:border-quiet'}`}
  >
    Import spreadsheet
  </Link>
);

function Movers(props: { name: string; index: number; length: number; onMove: (to: number) => void }) {
  const { name, index, length, onMove } = props;
  return (
    <span className="flex">
      <Button
        look="link"
        className="px-2 text-sm"
        aria-label={`Move ${name} up`}
        disabled={index === 0}
        onClick={() => onMove(index - 1)}
      >
        Up
      </Button>
      <Button
        look="link"
        className="px-2 text-sm"
        aria-label={`Move ${name} down`}
        disabled={index === length - 1}
        onClick={() => onMove(index + 1)}
      >
        Down
      </Button>
    </span>
  );
}

// ── Category ────────────────────────────────────────────────────────────────

function CategoryForm({ category, onSaved }: { category?: MenuCategory; onSaved: (id?: string) => void }) {
  const branchId = useBranchId();
  const refresh = useRefresh('menu');
  const taxes = useTaxGroups();
  const stations = useStations();
  const removal = useAction();
  if (!taxes.data || !stations.data) return <Loading query={taxes.error ? taxes : stations} />;
  return (
    <div className="grid gap-6">
      <Form
        submit={category ? 'Save' : 'Add category'}
        onSubmit={async ({ station, ...values }) => {
          const body = {
            name: values.name,
            name_hi: values.name_hi,
            tax_group_id: values.tax_group_id || null,
            serve_from: values.serve_from || null,
            serve_until: values.serve_until || null,
          };
          let id = category?.id;
          if (category) await api.put(`/menu/categories/${category.id}`, body);
          else id = (await api.post<{ id: string }>('/menu/categories', body)).id;
          if (category && station) {
            const station_id = station === 'default' ? null : station;
            await api.put(`/menu/categories/${category.id}/station`, { branch_id: branchId, station_id });
          }
          await refresh();
          onSaved(id);
        }}
      >
        <Field label="Name" name="name" defaultValue={category?.name} maxLength={80} autoComplete="off" autoFocus />
        <Field label="Name in Hindi" name="name_hi" lang="hi" defaultValue={category?.name_hi ?? ''} maxLength={80} />
        <div className="grid grid-cols-2 gap-4">
          <Field label="Served from" name="serve_from" type="time" defaultValue={category?.serve_from ?? ''} />
          <Field label="Until" name="serve_until" type="time" defaultValue={category?.serve_until ?? ''} />
        </div>
        <p className="-mt-3 text-sm text-quiet">Leave both empty if it is served all day.</p>
        {taxes.data.length > 1 && <TaxSelect value={category?.tax_group_id ?? null} inherit="Default tax" />}
        {category && stations.data.length > 1 && (
          <Select label="Cooked at" name="station" hint="Applies to all dishes that are in this category now.">
            <option value="">Leave as it is</option>
            {stations.data.map((s) => (
              <option key={s.id} value={s.is_default ? 'default' : s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        )}
      </Form>
      {category && (
        <div className="grid justify-items-start gap-3 border-t border-line pt-4">
          {removal.error}
          <Button
            look="danger"
            disabled={removal.busy}
            onClick={() =>
              removal.run(async () => {
                await api.delete(`/menu/categories/${category.id}`);
                await refresh();
                onSaved();
              })
            }
          >
            Remove category {category.name}
          </Button>
        </div>
      )}
    </div>
  );
}

// ── Choices ─────────────────────────────────────────────────────────────────

function Choices({ groups }: { groups: ModifierGroup[] }) {
  const [open, setOpen] = useState<'new' | ModifierGroup | null>(null);
  if (open) {
    return <ChoiceForm group={open === 'new' ? undefined : open} onBack={() => setOpen(null)} />;
  }
  return (
    <div className="grid gap-4">
      <p className="text-quiet">
        What a guest can decide for a dish, such as spice level or extra cheese. Make a choice once and use it for many
        dishes.
      </p>
      {groups.length > 0 && (
        <ul className="divide-y divide-line border-y border-line">
          {groups.map((group) => (
            <li key={group.id}>
              <button type="button" onClick={() => setOpen(group)} className="w-full py-3 text-left hover:text-brand">
                <span className="sr-only">Edit </span>
                <span className="font-semibold">{group.name}</span>
                <span className="block text-sm text-quiet">{group.options.map((o) => o.name).join(', ')}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <Button className="justify-self-start" onClick={() => setOpen('new')}>
        Add choice
      </Button>
    </div>
  );
}

function ChoiceForm({ group, onBack }: { group?: ModifierGroup; onBack: () => void }) {
  const refresh = useRefresh('menu');
  const removal = useAction();
  const options = usePricedRows(group?.options ?? [], 'options');
  return (
    <div className="grid gap-6">
      <Form
        submit={group ? 'Save' : 'Add choice'}
        secondary={
          <Button look="link" onClick={onBack}>
            Back to all choices
          </Button>
        }
        onSubmit={async (values) => {
          const body = {
            name: values.name,
            min_select: Number(values.min_select || Number.NaN),
            max_select: Number(values.max_select || Number.NaN),
            options: options.read(),
          };
          if (group) await api.put(`/menu/modifier-groups/${group.id}`, { ...body, version: group.version });
          else await api.post('/menu/modifier-groups', body);
          await refresh();
          onBack();
        }}
      >
        <Field label="Name" name="name" placeholder="Spice level" defaultValue={group?.name} maxLength={80} autoFocus />
        {options.fields}
        <div className="grid grid-cols-2 gap-4">
          <Field
            label="Guest picks at least"
            name="min_select"
            inputMode="numeric"
            defaultValue={group?.min_select ?? 0}
            hint="0 if it is optional"
          />
          <Field label="And at most" name="max_select" inputMode="numeric" defaultValue={group?.max_select ?? 1} />
        </div>
      </Form>
      {group && (
        <div className="grid justify-items-start gap-3 border-t border-line pt-4">
          {removal.error}
          <Button
            look="danger"
            disabled={removal.busy}
            onClick={() =>
              removal.run(async () => {
                await api.delete(`/menu/modifier-groups/${group.id}`);
                await refresh();
                onBack();
              })
            }
          >
            Remove {group.name} from all dishes
          </Button>
        </div>
      )}
    </div>
  );
}
