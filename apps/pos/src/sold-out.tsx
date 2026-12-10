import type { Dish } from '@pos/contracts';
import { isAvailable } from '@pos/contracts/values';
import { api, Button, FoodMark, useAction } from '@pos/ui';
import { useState } from 'react';
import { useBranchId, useMenu, useRefresh } from './data.ts';
import { matches } from './dish-parts.tsx';
import { Loading, PageTitle } from './shell.tsx';

/** Made for a cook with wet hands: find the dish, one tap, done. */
export function SoldOutPage() {
  const query = useMenu();
  const [search, setSearch] = useState('');
  if (!query.data) return <Loading query={query} />;
  const { dishes, categories } = query.data;
  const gone = dishes.filter((d) => !isAvailable(d));
  const there = dishes.filter((d) => isAvailable(d) && matches(d, search));

  return (
    <>
      <PageTitle title="Sold out" />
      <div className="grid gap-8">
        {gone.length > 0 && (
          <section className="grid gap-2">
            <h2 className="font-semibold">Not available now</h2>
            <DishList dishes={gone} />
          </section>
        )}
        <section className="grid gap-3">
          <h2 className="font-semibold">What has run out?</h2>
          <input
            type="search"
            aria-label="Search dishes"
            placeholder="Search by name or code"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="min-h-14 w-full max-w-lg rounded-base border border-line bg-white px-4 text-lg"
          />
          {!there.length && <p className="text-quiet">{dishes.length ? 'No dish matches.' : 'The menu is empty.'}</p>}
          {categories.map((category) => {
            const own = there.filter((d) => d.category_id === category.id);
            return own.length ? (
              <section key={category.id} className="grid gap-1">
                <h3 className="text-quiet">{category.name}</h3>
                <DishList dishes={own} />
              </section>
            ) : null;
          })}
        </section>
      </div>
    </>
  );
}

const DishList = ({ dishes }: { dishes: Dish[] }) => (
  <ul className="divide-y divide-line border-y border-line bg-white">
    {dishes.map((dish) => (
      <Row key={dish.id} dish={dish} />
    ))}
  </ul>
);

function Row({ dish }: { dish: Dish }) {
  const branchId = useBranchId();
  const refresh = useRefresh('menu');
  const { run, busy, error } = useAction();
  const set = (state: string) =>
    run(async () => {
      await api.put(`/branches/${branchId}/menu-items/${dish.id}/availability`, { state });
      await refresh();
    });
  return (
    <li className="px-4 py-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="flex min-w-32 flex-1 items-center gap-2 font-medium">
          <FoodMark type={dish.food_type} />
          {dish.name}
        </span>
        {isAvailable(dish) ? (
          <span className="flex gap-2">
            <Button
              look="plain"
              disabled={busy}
              aria-label={`${dish.name}: sold out today`}
              onClick={() => set('sold_out_today')}
            >
              Today
            </Button>
            <Button
              look="plain"
              disabled={busy}
              aria-label={`${dish.name}: sold out until changed`}
              onClick={() => set('sold_out')}
            >
              Longer
            </Button>
          </span>
        ) : (
          <>
            <span className="text-quiet">{dish.sold_out?.until ? 'Back tomorrow' : 'Until you change it'}</span>
            <Button disabled={busy} aria-label={`${dish.name}: available again`} onClick={() => set('available')}>
              Available again
            </Button>
          </>
        )}
      </div>
      {error}
    </li>
  );
}
