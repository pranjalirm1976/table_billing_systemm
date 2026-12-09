// Reads a menu out of a spreadsheet that was made for people, not for us.
import { parseRupees } from './money.ts';

export type FoodType = 'veg' | 'non_veg' | 'egg';
export type DraftDish = {
  /** Row in the spreadsheet, counted from 1 as Excel does. */
  line: number;
  category: string;
  name: string;
  name_hi: string | null;
  description: string | null;
  short_code: string | null;
  food_type: FoodType;
  /** Nothing in the sheet said it; a person has to check. */
  food_type_guessed: boolean;
  variants: { name: string; price_paise: number }[];
};
export type ImportResult = { dishes: DraftDish[]; problems: { line: number; message: string }[] };

type Cell = string | number | boolean | Date | null | undefined;
type Column = 'name' | 'category' | 'price' | 'variant' | 'food' | 'description' | 'code' | 'hindi' | 'type';

const HEADINGS: Record<Column, string[]> = {
  name: [
    'name',
    'item',
    'items',
    'item name',
    'dish',
    'dishes',
    'dish name',
    'menu item',
    'particulars',
    'product',
    'product name',
    'food item',
  ],
  category: [
    'category',
    'categories',
    'category name',
    'item category',
    'menu category',
    'section',
    'group',
    'course',
    'main category',
  ],
  price: [
    'price',
    'prices',
    'rate',
    'rates',
    'mrp',
    'amount',
    'amt',
    'selling price',
    'base price',
    'item price',
    'dine in price',
    'rs',
  ],
  variant: ['variant', 'variation', 'variation name', 'variant name', 'size', 'portion', 'serving', 'serving size'],
  food: [
    'veg non veg',
    'veg nonveg',
    'veg nv',
    'veg or non veg',
    'veg',
    'is veg',
    'food type',
    'diet',
    'dietary',
    'attribute',
    'attributes',
    'veg egg non veg',
  ],
  description: ['description', 'desc', 'details', 'ingredients', 'item description'],
  code: ['code', 'short code', 'shortcode', 'item code', 'item no', 'item number', 'sku'],
  hindi: ['hindi', 'hindi name', 'name hindi', 'name in hindi', 'item name hindi'],
  type: ['type', 'item type'], // food type or category, the values decide
};
const PRICE_WORDS = /\b(price|rate|rs|inr|mrp|amount)\b/g;
const SIZE =
  /^(quarter|half|full|small|medium|large|regular|single|double|glass|bottle|pint|jug|plate|\d+ ?(ml|l|ltr|pcs?|pieces?|inch|g|gm|kg))$/;
/** Price columns that are not what a guest at a table pays. */
const OTHER_PRICE = /\b(online|swiggy|zomato|delivery|parcel|takeaway|cost|old|gst|tax|with|without|incl|excl)\b/;

const NON_VEG =
  /\b(chicken|mutton|lamb|goat|fish|prawns?|shrimps?|crabs?|squid|seafood|sea food|keema|kheema|kheemo|gosht|murgh?|machh?li|machh?i|jhinga|pork|bacon|ham|beef|buff|turkey|duck|quail|surmai|pomfret|rawas|bombil|bangda|rohu|hilsa|ilish|basa|tuna|salmon|anchov(y|ies)|pepperoni|salami|sausages?|nalli|paya|tangdi|rogan josh|non veg|nonveg)\b/;
const EGG = /\b(eggs?|anda|omelett?es?)\b/;

const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9ऀ-ॿ]+/g, ' ')
    .trim();
const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();
const title = (text: string) =>
  text
    .replace(/\b[a-z]/g, (c) => c.toUpperCase())
    .replace(/\b(\d+) ?(Ml|L|Ltr|G|Gm|Kg|Pcs?|Pieces?|Inch)\b/g, (_, n, unit) => `${n} ${unit.toLowerCase()}`);

/** 'CHICKEN TIKKA' → 'Chicken Tikka'. Words without a vowel are abbreviations, like BBQ. */
const calm = (text: string) =>
  text === text.toUpperCase() && /[A-Z]{3}/.test(text)
    ? text.replace(/[A-Z][A-Z'’]*/g, (w) => (/[AEIOUY]/.test(w) ? w.charAt(0) + w.slice(1).toLowerCase() : w))
    : text;

function cellText(cell: Cell): string {
  if (cell === null || cell === undefined || cell instanceof Date) return '';
  // Spreadsheets store 99.9 as 99.90000000000001.
  if (typeof cell === 'number') return String(Math.round(cell * 100) / 100);
  return tidy(String(cell));
}

function readFoodType(text: string, yesMeansVeg = false): FoodType | null {
  const value = plain(text);
  if (!value) return null;
  if (yesMeansVeg && /^(yes|y|true|1)$/.test(value)) return 'veg';
  if (yesMeansVeg && /^(no|n|false|0)$/.test(value)) return 'non_veg';
  if (/\bnon\b|^nonveg|^nv$|^n v$|\bmeat\b/.test(value)) return 'non_veg';
  if (/\beggless\b/.test(value)) return 'veg';
  if (/\begg|^e$/.test(value)) return 'egg';
  if (/^(v|veg|vegetarian|pure veg|vegan|jain|green)$/.test(value)) return 'veg';
  return null;
}

function guessFoodType(name: string, category: string): FoodType {
  const dish = plain(name);
  if (NON_VEG.test(dish)) return 'non_veg';
  if (EGG.test(dish)) return 'egg';
  if (/\b(veg|vegetable|paneer|eggless)\b/.test(dish)) return 'veg';
  const section = plain(category);
  if (NON_VEG.test(section)) return 'non_veg';
  return EGG.test(section) ? 'egg' : 'veg';
}

/** '180/320' is how many Indian menus write half and full. */
function readPrices(text: string): number[] | null {
  const parts = text
    .replace(/\bonly\b/gi, '')
    .replace(/\/\s*[-=]/g, '')
    .replace(/\/\s*$/, '')
    .split(/[/|]/);
  const prices = parts.map(parseRupees);
  return prices.every((p) => p !== null) ? prices : null;
}
const SHARED_NAMES: Record<number, string[]> = { 2: ['Half', 'Full'], 3: ['Small', 'Medium', 'Large'] };

type Layout = { columns: Partial<Record<Column, number>>; sizes: { index: number; name: string }[] };

function readHeadings(row: string[]): Layout | null {
  const columns: Layout['columns'] = {};
  const sizes: Layout['sizes'] = [];
  row.forEach((cell, index) => {
    const heading = plain(cell);
    if (!heading) return;
    const known = (Object.keys(HEADINGS) as Column[]).find((c) => HEADINGS[c].includes(heading));
    if (known) {
      columns[known] ??= index;
      return;
    }
    const rest = tidy(heading.replace(PRICE_WORDS, ''));
    if (OTHER_PRICE.test(heading)) return;
    if (!rest)
      columns.price ??= index; // 'Price (Rs.)'
    else if (SIZE.test(rest) || rest !== heading) sizes.push({ index, name: title(rest) });
  });
  const hasPrice = columns.price !== undefined || sizes.length > 0;
  return columns.name !== undefined && hasPrice ? { columns, sizes } : null;
}

/** `defaultCategory` is for dishes above the first section, or sheets without any. */
export function parseMenu(input: Cell[][], defaultCategory = 'Menu'): ImportResult {
  const rows = input.map((row) => row.map(cellText));
  const problems: ImportResult['problems'] = [];
  const headingAt = rows.slice(0, 20).findIndex((row) => readHeadings(row));
  const layout = readHeadings(rows[headingAt] ?? []);
  if (!layout) {
    return {
      dishes: [],
      problems: [{ line: 1, message: 'No headings found. One row must contain at least "Name" and "Price".' }],
    };
  }
  const { columns, sizes } = layout;
  const body = rows.slice(headingAt + 1);
  if (columns.type !== undefined) {
    const at = columns.type;
    const isFood = body.some((row) => readFoodType(row[at] ?? ''));
    columns[isFood ? 'food' : 'category'] ??= at;
  }
  const yesMeansVeg = ['veg', 'is veg'].includes(plain(rows[headingAt]?.[columns.food ?? -1] ?? ''));
  const get = (row: string[], column: Column) => row[columns[column] ?? -1] ?? '';

  const dishes = new Map<string, DraftDish>();
  const codes = new Set<string>();
  let category = '';
  let emptySection: { line: number; name: string } | null = null;
  /** A title without dishes below it may be a dish whose price is missing. It must not vanish. */
  const reportEmptySection = () => {
    if (emptySection) problems.push({ line: emptySection.line, message: `"${emptySection.name}" has no price.` });
    emptySection = null;
  };

  const readRow = (row: string[], offset: number): void => {
    const line = headingAt + offset + 2;
    const problem = (message: string) => void problems.push({ line, message });
    const filled = row.filter(Boolean);
    if (!filled.length || (readHeadings(row) && filled.length > 1)) return; // blank, or headings repeated per page

    const ownCategory = get(row, 'category');
    if (ownCategory) category = ownCategory; // merged cells fill only the first row
    let name = get(row, 'name');

    const prices = sizes
      .map((size) => ({ name: size.name, text: row[size.index] ?? '' }))
      .filter((p) => p.text && !/^[-–—.]+$/.test(p.text));
    const single = get(row, 'price');
    if (single && !/^[-–—.]+$/.test(single)) prices.unshift({ name: get(row, 'variant'), text: single });

    if (!prices.length) {
      // A line with nothing but a title starts a new section.
      if (columns.category === undefined && filled.length === 1) {
        reportEmptySection();
        category = filled[0] ?? '';
        emptySection = { line, name: category };
      } else if (name) problem(`"${name}" has no price.`);
      return;
    }
    if (!name) {
      problem('This row has a price but no name.');
      return;
    }

    let marked: FoodType | null = null;
    name = tidy(
      name.replace(/[([]\s*(v|veg|nv|n\/v|non[- ]?veg|egg)\s*[)\]]\s*$/i, (_, mark: string) => {
        marked = readFoodType(mark);
        return '';
      }),
    );
    name = calm(name);
    if (name.length > 120) {
      problem(`"${name.slice(0, 40)}…" is longer than 120 characters.`);
      return;
    }

    const variants: DraftDish['variants'] = [];
    for (const price of prices) {
      const amounts = readPrices(price.text);
      const names = amounts && (amounts.length === 1 ? [price.name || 'Regular'] : SHARED_NAMES[amounts.length]);
      if (!amounts || !names) {
        problem(`"${name}": "${price.text}" is not a price.`);
        return;
      }
      amounts.forEach((price_paise, i) => void variants.push({ name: (names[i] ?? '').slice(0, 40), price_paise }));
    }

    emptySection = null;
    const section = calm(tidy(category)).slice(0, 80) || defaultCategory;
    const key = `${section.toLowerCase()}\n${name.toLowerCase()}`;
    const same = dishes.get(key);
    if (same) {
      for (const variant of variants) {
        const twin = same.variants.find((v) => v.name.toLowerCase() === variant.name.toLowerCase());
        if (!twin) same.variants.push(variant);
        else problem(`"${name}" is already in row ${same.line}. This row is ignored.`);
      }
      return;
    }

    let code: string | null = get(row, 'code').slice(0, 12) || null;
    if (code && codes.has(code.toLowerCase())) {
      problem(`Code ${code} is used twice. "${name}" comes in without a code.`);
      code = null;
    }
    if (code) codes.add(code.toLowerCase());

    const known = readFoodType(get(row, 'food'), yesMeansVeg) ?? marked;
    dishes.set(key, {
      line,
      category: section,
      name,
      name_hi: get(row, 'hindi').slice(0, 120) || null,
      description: get(row, 'description').slice(0, 600) || null,
      short_code: code,
      food_type: known ?? guessFoodType(name, section),
      food_type_guessed: !known,
      variants,
    });
  };
  for (const [offset, row] of body.entries()) readRow(row, offset);
  reportEmptySection();
  for (const { variants } of dishes.values()) {
    // Next to a 'Half' column a dish with one price stands under 'Full', but it has no sizes.
    const [only] = variants;
    if (only?.name === 'Full' && variants.length === 1) only.name = 'Regular';
  }
  if (!dishes.size && !problems.length)
    problems.push({ line: headingAt + 1, message: 'There are no dishes below the headings.' });
  return { dishes: [...dishes.values()], problems };
}
