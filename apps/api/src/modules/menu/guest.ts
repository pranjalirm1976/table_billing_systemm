import { type GuestMenu, isAvailable, isServed, type Menu } from '@pos/contracts';

/** What a guest's phone gets: no codes, taxes or stations. `now` is the branch's time, like '18:30'. */
export function guestMenu(menu: Menu, now: string): GuestMenu {
  const groups = new Map(menu.modifier_groups.map(({ version, ...group }) => [group.id, group]));
  const dishesOf = Map.groupBy(menu.dishes, (dish) => dish.category_id);
  return {
    categories: menu.categories
      .map((category) => ({
        id: category.id,
        name: category.name,
        name_hi: category.name_hi,
        served: category.serve_from && `${category.serve_from} to ${category.serve_until}`,
        dishes: (dishesOf.get(category.id) ?? []).map((dish) => ({
          id: dish.id,
          name: dish.name,
          name_hi: dish.name_hi,
          description: dish.description,
          food_type: dish.food_type,
          image_url: dish.image_url,
          available: isAvailable(dish) && isServed(category, now),
          variants: dish.variants,
          choices: dish.modifier_group_ids.flatMap((id) => groups.get(id) ?? []),
        })),
      }))
      .filter((category) => category.dishes.length),
  };
}
