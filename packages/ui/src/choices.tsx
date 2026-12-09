// Size and choices of one dish, for a guest's phone and for the till alike.
import { useState } from 'react';
import { formatRupees } from './format.ts';

type Option = { id: string; name: string; price_paise: number };
export type ChoiceGroup = { id: string; name: string; min_select: number; max_select: number; options: Option[] };
export type ChoiceDish = { variants: Option[]; choices: ChoiceGroup[] };

export const hasChoices = (dish: ChoiceDish) => dish.variants.length > 1 || dish.choices.length > 0;

/** What has been picked so far, and what is still missing. */
export function useDishChoices(dish: ChoiceDish) {
  const [variantId, setVariantId] = useState(dish.variants.length === 1 ? dish.variants[0]?.id : undefined);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [asked, setAsked] = useState(false);
  const variant = dish.variants.find((v) => v.id === variantId);
  const options = dish.choices.flatMap((g) => g.options).filter((o) => picked.has(o.id));
  const missing = [
    ...(variant ? [] : ['size']),
    ...dish.choices.filter((g) => g.options.filter((o) => picked.has(o.id)).length < g.min_select).map((g) => g.id),
  ];
  const toggle = (group: ChoiceGroup, id: string) => {
    const next = new Set(picked);
    if (group.max_select === 1) for (const option of group.options) if (option.id !== id) next.delete(option.id);
    if (next.has(id) && !(group.max_select === 1 && group.min_select === 1)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };
  return {
    variant,
    setVariantId,
    picked,
    toggle,
    missing,
    asked,
    /** Price of one, with the choices. */
    each: options.reduce((sum, o) => sum + o.price_paise, variant?.price_paise ?? 0),
    /** The finished choice, or null after pointing at what is missing. */
    take: (): { variant_id: string; option_ids: string[] } | null => {
      setAsked(true);
      if (!variant || missing.length) {
        document.getElementById(`choose-${missing[0]}`)?.scrollIntoView({ block: 'nearest' });
        return null;
      }
      return { variant_id: variant.id, option_ids: [...picked] };
    },
  };
}

export function DishChoices({ dish, state }: { dish: ChoiceDish; state: ReturnType<typeof useDishChoices> }) {
  const { variant, setVariantId, picked, toggle, missing, asked } = state;
  return (
    <>
      {asked && missing.length > 0 && (
        <p role="alert" className="mb-3 text-late">
          Please choose what is marked.
        </p>
      )}
      {dish.variants.length > 1 && (
        <Options
          id="size"
          title="Size"
          note="Choose one"
          late={asked && missing.includes('size')}
          single
          options={dish.variants}
          isPicked={(id) => id === variant?.id}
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
    </>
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
  options: Option[];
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
