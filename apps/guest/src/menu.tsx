import type { GuestDish, GuestMenu } from '@pos/contracts';
import { Button, FoodMark, formatRupees } from '@pos/ui';
import { useEffect, useRef, useState } from 'react';
import { type Cart, MAX_QUANTITY } from './cart.ts';
import { Sheet, Stepper } from './parts.tsx';

const hasChoices = (dish: GuestDish) => dish.variants.length > 1 || dish.choices.length > 0;

export function MenuView({ menu, cart, canOrder }: { menu: GuestMenu; cart: Cart; canOrder: boolean }) {
  const [search, setSearch] = useState('');
  const [vegOnly, setVegOnly] = useState(false);
  const [open, setOpen] = useState<GuestDish | null>(null);
  const term = search.trim().toLowerCase();
  const categories = menu.categories
    .map((category) => ({
      ...category,
      dishes: category.dishes.filter(
        (dish) =>
          (!vegOnly || dish.food_type === 'veg') &&
          (!term ||
            [dish.name, dish.name_hi, dish.description, category.name].some((t) => t?.toLowerCase().includes(term))),
      ),
    }))
    .filter((category) => category.dishes.length);

  return (
    <main>
      <div className="flex items-center gap-4 px-4 pt-4">
        <input
          type="search"
          aria-label="Search dishes"
          placeholder="Search dishes"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="min-h-12 w-full min-w-0 rounded-base border border-line bg-surface px-3"
        />
        <label className="flex min-h-12 shrink-0 items-center gap-2 font-medium">
          <input
            type="checkbox"
            checked={vegOnly}
            onChange={(event) => setVegOnly(event.target.checked)}
            className="size-5 accent-brand"
          />
          Veg only
        </label>
      </div>
      <CategoryBar categories={categories} />
      {categories.map((category) => (
        <section key={category.id} id={category.id} className="scroll-mt-28 px-4 pt-5">
          <h2 className="text-xl font-semibold">
            {category.name}
            {category.name_hi && <span className="ml-2 font-normal text-quiet">{category.name_hi}</span>}
          </h2>
          {category.served && <p className="text-sm text-quiet">Served {category.served}</p>}
          <ul className="divide-y divide-line">
            {category.dishes.map((dish) => (
              <DishRow key={dish.id} dish={dish} cart={cart} canOrder={canOrder} onChoose={() => setOpen(dish)} />
            ))}
          </ul>
        </section>
      ))}
      {!categories.length && (
        <p className="px-4 py-8 text-quiet">
          {menu.categories.length
            ? 'Nothing found. Try another word.'
            : 'The menu is being prepared. Please ask our staff.'}
        </p>
      )}
      {open && <ChoiceSheet dish={open} cart={cart} onClose={() => setOpen(null)} />}
    </main>
  );
}

function CategoryBar({ categories }: { categories: { id: string; name: string }[] }) {
  const [current, setCurrent] = useState('');
  const bar = useRef<HTMLElement>(null);
  const ids = categories.map((c) => c.id).join();

  useEffect(() => {
    const seen = new Set<string>();
    const order = ids.split(',');
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) seen.add(entry.target.id);
          else seen.delete(entry.target.id);
        }
        const first = order.find((id) => seen.has(id));
        if (first) setCurrent(first);
      },
      { rootMargin: '-116px 0px -50% 0px' },
    );
    for (const id of order) {
      const section = document.getElementById(id);
      if (section) observer.observe(section);
    }
    return () => observer.disconnect();
  }, [ids]);

  // Keeps the name of the visible part in view, without moving the page itself.
  useEffect(() => {
    const link = bar.current?.querySelector<HTMLElement>(`[href="#${current}"]`);
    if (link && bar.current) bar.current.scrollTo({ left: link.offsetLeft - 16 });
  }, [current]);

  if (categories.length < 2) return null;
  return (
    <nav
      ref={bar}
      aria-label="Categories"
      className="sticky top-16 z-10 mt-2 flex gap-5 overflow-x-auto border-b border-line bg-white px-4 [scrollbar-width:none]"
    >
      {categories.map((category) => (
        <a
          key={category.id}
          href={`#${category.id}`}
          aria-current={current === category.id ? 'true' : undefined}
          onClick={(event) => {
            event.preventDefault(); // the address stays the one of the table
            document.getElementById(category.id)?.scrollIntoView();
          }}
          className={`flex min-h-12 shrink-0 items-center border-b-2 font-medium ${
            current === category.id ? 'border-brand text-ink' : 'border-transparent text-quiet'
          }`}
        >
          {category.name}
        </a>
      ))}
    </nav>
  );
}

type RowProps = { dish: GuestDish; cart: Cart; canOrder: boolean; onChoose: () => void };

function DishRow({ dish, cart, canOrder, onChoose }: RowProps) {
  const prices = dish.variants.map((v) => v.price_paise);
  const lowest = Math.min(...prices);
  return (
    <li className="flex items-start justify-between gap-4 py-4">
      <div className="min-w-0">
        <p className="flex items-start gap-2 text-lg leading-snug font-medium">
          <span className="flex h-[1.375em] items-center">
            <FoodMark type={dish.food_type} />
          </span>
          <span className={dish.available ? '' : 'text-quiet'}>
            {dish.name}
            {dish.name_hi && <span className="block text-base font-normal text-quiet">{dish.name_hi}</span>}
          </span>
        </p>
        <p className="mt-0.5 font-semibold tabular-nums">
          {prices.some((p) => p !== lowest) && <span className="font-normal text-quiet">from </span>}
          {formatRupees(lowest)}
        </p>
        {dish.description && <p className="mt-1 text-quiet">{dish.description}</p>}
      </div>
      <div className="grid w-28 shrink-0 gap-2">
        {dish.image_url && (
          <img
            src={dish.image_url}
            alt=""
            loading="lazy"
            width={112}
            height={84}
            className="aspect-4/3 w-full rounded-base bg-surface object-cover"
          />
        )}
        {!dish.available ? (
          <p className="py-2 text-center text-quiet">Not available</p>
        ) : (
          canOrder && <AddButton dish={dish} cart={cart} onChoose={onChoose} />
        )}
      </div>
    </li>
  );
}

function AddButton({ dish, cart, onChoose }: Omit<RowProps, 'canOrder'>) {
  const count = cart.countOf(dish);
  const blocked = cart.sending || cart.unknown;
  const only = dish.variants[0];
  // A single dish with a note is still the same dish here: the last line changes.
  const line = cart.lines.findLast((l) => l.dish?.id === dish.id);
  if (count && !hasChoices(dish) && line) {
    return (
      <Stepper
        name={dish.name}
        value={count}
        max={line.quantity >= MAX_QUANTITY ? count : count + 1}
        disabled={blocked}
        onChange={(next) => cart.update(line.id, { quantity: line.quantity + next - count })}
      />
    );
  }
  return (
    <Button
      look="plain"
      className="!border-brand !px-2 !text-brand"
      aria-label={`Add ${dish.name}`}
      disabled={blocked}
      onClick={() => (hasChoices(dish) || !only ? onChoose() : cart.add({ variant_id: only.id, option_ids: [] }))}
    >
      {count ? `${count} added` : 'Add'}
    </Button>
  );
}

function ChoiceSheet({ dish, cart, onClose }: { dish: GuestDish; cart: Cart; onClose: () => void }) {
  const [variantId, setVariantId] = useState(dish.variants.length === 1 ? dish.variants[0]?.id : undefined);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [quantity, setQuantity] = useState(1);
  const [asked, setAsked] = useState(false);
  const variant = dish.variants.find((v) => v.id === variantId);
  const options = dish.choices.flatMap((g) => g.options).filter((o) => picked.has(o.id));
  const each = options.reduce((sum, o) => sum + o.price_paise, variant?.price_paise ?? 0);
  const missing = [
    ...(variant ? [] : ['size']),
    ...dish.choices.filter((g) => g.options.filter((o) => picked.has(o.id)).length < g.min_select).map((g) => g.id),
  ];

  const toggle = (group: GuestDish['choices'][number], id: string) => {
    const next = new Set(picked);
    if (group.max_select === 1) for (const option of group.options) if (option.id !== id) next.delete(option.id);
    if (next.has(id) && !(group.max_select === 1 && group.min_select === 1)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };

  return (
    <Sheet
      title={dish.name}
      onClose={onClose}
      footer={(close) => (
        <div className="grid gap-3">
          {asked && missing.length > 0 && (
            <p role="alert" className="text-late">
              Please choose what is marked above.
            </p>
          )}
          <div className="flex gap-3">
            <div className="w-32 shrink-0">
              <Stepper name={dish.name} value={quantity} min={1} max={MAX_QUANTITY} onChange={setQuantity} />
            </div>
            <Button
              className="grow tabular-nums"
              onClick={() => {
                setAsked(true);
                if (!variant || missing.length) {
                  document.getElementById(`choose-${missing[0]}`)?.scrollIntoView({ block: 'nearest' });
                  return;
                }
                cart.add({ variant_id: variant.id, option_ids: [...picked] }, quantity);
                close();
              }}
            >
              {variant ? `Add for ${formatRupees(each * quantity)}` : 'Add'}
            </Button>
          </div>
        </div>
      )}
    >
      {dish.variants.length > 1 && (
        <Options
          id="size"
          title="Size"
          note="Choose one"
          late={asked && missing.includes('size')}
          single
          options={dish.variants}
          isPicked={(id) => id === variantId}
          onPick={setVariantId}
          price={(paise) => formatRupees(paise)}
        />
      )}
      {dish.choices.map((group) => {
        const full = group.max_select > 1 && group.options.filter((o) => picked.has(o.id)).length >= group.max_select;
        return (
          <Options
            key={group.id}
            id={group.id}
            title={group.name}
            note={choiceNote(group.min_select, group.max_select, group.options.length)}
            late={asked && missing.includes(group.id)}
            single={group.max_select === 1 && group.min_select === 1}
            options={group.options}
            isPicked={(id) => picked.has(id)}
            isBlocked={(id) => full && !picked.has(id)}
            onPick={(id) => toggle(group, id)}
            price={(paise) => (paise ? `+ ${formatRupees(paise)}` : '')}
          />
        );
      })}
    </Sheet>
  );
}

function choiceNote(min: number, max: number, count: number) {
  if (min === max) return min === 1 ? 'Choose one' : `Choose ${min}`;
  if (min) return `Choose ${min} to ${max}`;
  return max >= count ? 'If you like' : `Up to ${max}, if you like`;
}

function Options(props: {
  id: string;
  title: string;
  note: string;
  late: boolean;
  single: boolean;
  options: { id: string; name: string; price_paise: number }[];
  isPicked: (id: string) => boolean;
  isBlocked?: (id: string) => boolean;
  onPick: (id: string) => void;
  price: (paise: number) => string;
}) {
  return (
    <fieldset id={`choose-${props.id}`} className="mb-4">
      <legend className="flex w-full items-baseline justify-between gap-3 pb-1">
        <span className="font-semibold">{props.title}</span>
        <span className={props.late ? 'font-semibold text-late' : 'text-sm text-quiet'}>{props.note}</span>
      </legend>
      <div className="divide-y divide-line border-y border-line">
        {props.options.map((option) => (
          <label key={option.id} className="flex min-h-12 items-center gap-3 has-disabled:text-quiet">
            <input
              type={props.single ? 'radio' : 'checkbox'}
              name={props.id}
              checked={props.isPicked(option.id)}
              disabled={props.isBlocked?.(option.id)}
              onChange={() => props.onPick(option.id)}
              className="size-5 shrink-0 accent-brand"
            />
            <span className="grow">{option.name}</span>
            <span className="tabular-nums">{props.price(option.price_paise)}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
