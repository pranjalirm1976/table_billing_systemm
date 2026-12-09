// Small pieces shared by the menu screens.
import type { Dish, FoodType } from '@pos/contracts';
import { paiseToText, parseRupees } from '@pos/domain';
import { Button, Field, formatRupees, Select } from '@pos/ui';
import { useState } from 'react';
import { useTaxGroups } from './data.ts';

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

export function matches(dish: Dish, search: string) {
  const term = search.trim().toLowerCase();
  return (
    !term ||
    dish.name.toLowerCase().includes(term) ||
    dish.name_hi?.includes(term) ||
    dish.short_code?.toLowerCase() === term
  );
}

export const priceText = (variants: { name: string; price_paise: number }[]) =>
  variants.length === 1
    ? formatRupees(variants[0]?.price_paise ?? 0)
    : variants.map((v) => `${v.name} ${formatRupees(v.price_paise)}`).join(', ');

export function TaxSelect({ value, inherit }: { value: string | null; inherit: string }) {
  const taxes = useTaxGroups();
  return (
    <Select label="Tax" name="tax_group_id" defaultValue={value ?? ''}>
      <option value="">{inherit}</option>
      {taxes.data?.map((t) => (
        <option key={t.id} value={t.id}>
          {t.name}
        </option>
      ))}
    </Select>
  );
}

type Row = { key: number; id?: string; name: string; price: string };

/**
 * Sizes of a dish, or options of a choice: a name and a price per line. With a single
 * size there is nothing to name, so only the price is asked.
 */
export function usePricedRows(
  initial: { id?: string; name: string; price_paise: number }[],
  kind: 'sizes' | 'options',
) {
  const start = (): Row[] =>
    initial.length
      ? initial.map((r, key) => ({ key, id: r.id, name: r.name, price: paiseToText(r.price_paise) }))
      : [{ key: 0, name: kind === 'sizes' ? 'Regular' : '', price: '' }];
  const [rows, setRows] = useState(start);
  const field = kind === 'sizes' ? 'variants' : 'options';
  const plain = kind === 'sizes' && rows.length === 1 && rows[0]?.name === 'Regular';
  const change = (key: number, patch: Partial<Row>) =>
    setRows((all) => all.map((row) => (row.key === key ? { ...row, ...patch } : row)));

  return {
    /** Puts the typed text into the shape the server expects. */
    read: () =>
      rows.map(({ id, name, price }) => ({
        id,
        name: name.trim(),
        // An option without a price costs nothing extra; a dish without a price is a mistake.
        price_paise: kind === 'options' && !price.trim() ? 0 : parseRupees(price),
      })),
    fields: (
      <div className="grid gap-2">
        {rows.map((row, i) => (
          <div key={row.key} className={plain ? 'max-w-48' : 'grid grid-cols-[1fr_7rem_auto] items-start gap-2'}>
            {!plain && (
              <Field
                label={kind === 'sizes' ? `Size ${i + 1}` : `Option ${i + 1}`}
                name={`${field}.${i}.name`}
                value={row.name}
                maxLength={40}
                autoComplete="off"
                onChange={(event) => change(row.key, { name: event.target.value })}
              />
            )}
            <Field
              label={kind === 'sizes' ? 'Price in ₹' : 'Extra ₹'}
              name={`${field}.${i}.price_paise`}
              value={row.price}
              inputMode="decimal"
              autoComplete="off"
              onChange={(event) => change(row.key, { price: event.target.value })}
            />
            {!plain && rows.length > 1 && (
              <Button
                look="link"
                className="mt-7"
                aria-label={`Remove ${row.name || `line ${i + 1}`}`}
                onClick={() => setRows((all) => all.filter((r) => r.key !== row.key))}
              >
                Remove
              </Button>
            )}
          </div>
        ))}
        <Button
          look="link"
          className="justify-self-start"
          onClick={() =>
            setRows((all) => {
              const named = plain ? all.map((row) => ({ ...row, name: 'Half' })) : all;
              const key = Math.max(...all.map((r) => r.key)) + 1;
              return [...named, { key, name: plain ? 'Full' : '', price: '' }];
            })
          }
        >
          {plain ? 'Sell in several sizes, like half and full' : kind === 'sizes' ? 'Add size' : 'Add option'}
        </Button>
      </div>
    ),
  };
}
