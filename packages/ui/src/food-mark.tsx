import type { FoodType } from '@pos/contracts';

export const FOOD_LABELS: Record<FoodType, string> = { veg: 'Veg', non_veg: 'Non-veg', egg: 'Egg' };

/** The marks every guest in India knows: a dot for veg, a triangle for non-veg. */
export function FoodMark({ type }: { type: FoodType }) {
  return (
    <svg
      viewBox="0 0 16 16"
      role="img"
      aria-label={FOOD_LABELS[type]}
      className={`size-4 shrink-0 ${type === 'veg' ? 'text-brand' : 'text-nonveg'}`}
    >
      <rect x="1" y="1" width="14" height="14" fill="white" stroke="currentColor" strokeWidth="1.5" />
      {type === 'veg' && <circle cx="8" cy="8" r="3.6" fill="currentColor" />}
      {type === 'non_veg' && <path d="M8 4 12 11.5H4Z" fill="currentColor" />}
      {type === 'egg' && <ellipse cx="8" cy="8.3" rx="3" ry="4" fill="none" stroke="currentColor" strokeWidth="1.5" />}
    </svg>
  );
}
