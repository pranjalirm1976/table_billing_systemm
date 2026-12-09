import type { FoodType } from '@pos/contracts';
import { type DraftDish, type ImportResult, parseMenu } from '@pos/domain';
import { api, Button, FOOD_LABELS, FoodMark, Notice, useAction } from '@pos/ui';
import { Link } from '@tanstack/react-router';
import Papa from 'papaparse';
import { useState } from 'react';
import readExcel from 'read-excel-file/browser';
import { useMenu, useRefresh } from './data.ts';
import { priceText } from './dish-parts.tsx';
import { PageTitle } from './shell.tsx';

const TEMPLATE = [
  ['Category', 'Name', 'Price', 'Half price', 'Veg / Non-veg', 'Description', 'Code', 'Hindi name'],
  ['Starters', 'Paneer Tikka', 280, '', 'Veg', 'Cottage cheese from the tandoor', 101, 'पनीर टिक्का'],
  ['Main course', 'Butter Chicken', 420, 240, 'Non-veg', '', 201, ''],
];

type Table = Parameters<typeof parseMenu>[0];
type Found = { dishes: DraftDish[]; problems: (ImportResult['problems'][number] & { sheet: string })[] };
type Sheet = { name: string; rows: Table };

async function readFile(file: File): Promise<Sheet[]> {
  if (/\.(csv|tsv|txt)$/i.test(file.name)) return [{ name: '', rows: readText(await file.text()) }];
  const sheets = await readExcel(file);
  return sheets.map((s) => ({ name: sheets.length > 1 ? s.sheet : '', rows: s.data as Table }));
}
const readText = (text: string) => Papa.parse<string[]>(text.replace(/^﻿/, ''), { skipEmptyLines: false }).data;

/** Restaurants often keep one sheet per section, so every sheet with headings is read. */
function readSheets(sheets: Sheet[]): Found {
  const results = sheets.map((s) => ({ name: s.name, ...parseMenu(s.rows, s.name || undefined) }));
  const useful = results.filter((r) => r.dishes.length);
  return {
    dishes: useful.flatMap((r) => r.dishes),
    problems: (useful.length ? useful : results.slice(0, 1)).flatMap((r) =>
      r.problems.map((p) => ({ ...p, sheet: r.name })),
    ),
  };
}

export function ImportPage() {
  const [found, setFound] = useState<Found | null>(null);
  const [result, setResult] = useState<{ added: number; updated: number; codes_skipped: string[] } | null>(null);

  if (result) {
    return (
      <>
        <PageTitle title="Menu imported" />
        <div className="grid max-w-xl justify-items-start gap-4">
          <p>
            {count(result.added, 'dish', 'dishes')} added, {result.updated} updated.
          </p>
          {result.codes_skipped.length > 0 && (
            <Notice tone="wait">
              These codes belong to other dishes and were left out: {result.codes_skipped.join(', ')}.
            </Notice>
          )}
          <Link
            to="/menu"
            className="flex min-h-12 items-center rounded-base bg-brand px-4 font-semibold text-white hover:bg-brand-dark"
          >
            See the menu
          </Link>
        </div>
      </>
    );
  }
  return (
    <>
      <PageTitle
        title="Import menu"
        action={
          <Link to="/menu" className="font-semibold text-brand underline underline-offset-4">
            Back to menu
          </Link>
        }
      />
      {found?.dishes.length ? (
        <Preview found={found} onBack={() => setFound(null)} onDone={setResult} />
      ) : (
        <Source failed={found} onFound={setFound} />
      )}
    </>
  );
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Source({ failed, onFound }: { failed: Found | null; onFound: (found: Found) => void }) {
  const [error, setError] = useState('');
  const [pasted, setPasted] = useState('');
  const load = async (file: File) => {
    setError('');
    try {
      onFound(readSheets(await readFile(file)));
    } catch {
      setError('This file could not be read. Save it as .xlsx or .csv and try again.');
    }
  };
  return (
    <div className="grid max-w-2xl gap-6">
      <p>
        One row per dish, with headings above. Name and price are enough. Sections, half and full prices, veg marks and
        codes are recognised when they are there. Nothing is saved before you have seen it.
      </p>
      {failed && <Notice tone="late">{failed.problems[0]?.message ?? 'No dishes were found.'}</Notice>}
      {error && <Notice tone="late">{error}</Notice>}
      <div className="flex flex-wrap items-center gap-4">
        <label className="flex min-h-12 cursor-pointer items-center rounded-base bg-brand px-4 font-semibold text-white focus-within:outline-3 focus-within:outline-offset-2 focus-within:outline-brand hover:bg-brand-dark">
          Choose file
          <input
            type="file"
            accept=".xlsx,.csv,.tsv,.txt"
            className="sr-only"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void load(file);
              event.target.value = '';
            }}
          />
        </label>
        <Button look="link" onClick={downloadTemplate}>
          Download a template
        </Button>
      </div>
      <div className="grid justify-items-start gap-2">
        <label htmlFor="paste" className="font-medium">
          Or copy the cells in Excel or Google Sheets and paste them here
        </label>
        <textarea
          id="paste"
          rows={5}
          value={pasted}
          onChange={(event) => setPasted(event.target.value)}
          className="w-full rounded-base border border-line bg-white p-3"
        />
        <Button
          look="plain"
          disabled={!pasted.trim()}
          onClick={() => onFound(readSheets([{ name: '', rows: readText(pasted) }]))}
        >
          Read pasted cells
        </Button>
      </div>
    </div>
  );
}

function downloadTemplate() {
  // Excel reads Hindi correctly only with the mark at the start.
  const file = new Blob([`﻿${Papa.unparse(TEMPLATE)}`], { type: 'text/csv' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = 'menu-template.csv';
  link.click();
  URL.revokeObjectURL(link.href);
}

function Preview(props: {
  found: Found;
  onBack: () => void;
  onDone: (result: { added: number; updated: number; codes_skipped: string[] }) => void;
}) {
  const { found, onBack, onDone } = props;
  const menu = useMenu();
  const refresh = useRefresh('menu');
  const { run, busy, error } = useAction();
  const [dishes, setDishes] = useState(found.dishes);
  const [checked, setChecked] = useState(false);
  const guessed = found.dishes.filter((d) => d.food_type_guessed).length;

  const categoryNames = new Map(menu.data?.categories.map((c) => [c.id, c.name.toLowerCase()]));
  const existing = new Set(
    menu.data?.dishes.map((d) => `${categoryNames.get(d.category_id)}\n${d.name.toLowerCase()}`),
  );
  const isKnown = (d: DraftDish) => existing.has(`${d.category.toLowerCase()}\n${d.name.toLowerCase()}`);
  const updates = dishes.filter(isKnown).length;
  const sections = Map.groupBy(dishes, (d) => d.category);

  const setType = (dish: DraftDish, food_type: FoodType) =>
    setDishes((all) => all.map((d) => (d === dish ? { ...d, food_type, food_type_guessed: false } : d)));

  return (
    <div className="grid gap-6">
      <p className="text-lg">
        <strong>{count(dishes.length, 'dish', 'dishes')}</strong> in {count(sections.size, 'category', 'categories')}.
        {updates > 0 && ` ${updates} of them are already on the menu and get the prices from the sheet.`}
      </p>
      {found.problems.length > 0 && (
        <section className="grid gap-2 rounded-base bg-wait-soft p-4 text-wait">
          <h2 className="font-semibold">{count(found.problems.length, 'row needs', 'rows need')} your attention</h2>
          <ul className="max-h-48 overflow-y-auto">
            {found.problems.map((p) => (
              <li key={`${p.sheet} ${p.line} ${p.message}`}>
                {p.sheet ? `${p.sheet}, row` : 'Row'} {p.line}: {p.message}
              </li>
            ))}
          </ul>
        </section>
      )}
      {[...sections].map(([name, list]) => (
        <section key={name} className="grid gap-1">
          <h2 className="font-semibold">{name}</h2>
          <ul className="divide-y divide-line border-y border-line bg-white">
            {list.map((dish) => (
              <li key={`${dish.line} ${dish.name}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-1">
                <span className="flex min-w-48 flex-1 items-center gap-2">
                  <FoodMark type={dish.food_type} />
                  {dish.name}
                </span>
                <span className="tabular-nums">{priceText(dish.variants)}</span>
                {updates > 0 && <span className="w-16 text-sm text-quiet">{isKnown(dish) ? 'Update' : 'New'}</span>}
                <select
                  aria-label={`Kind of food of ${dish.name}`}
                  value={dish.food_type}
                  onChange={(event) => setType(dish, event.target.value as FoodType)}
                  className={`min-h-11 w-28 rounded-base border bg-white px-2 ${dish.food_type_guessed ? 'border-wait text-wait' : 'border-line'}`}
                >
                  {Object.entries(FOOD_LABELS).map(([type, label]) => (
                    <option key={type} value={type}>
                      {label}
                      {dish.food_type_guessed && type === dish.food_type ? '?' : ''}
                    </option>
                  ))}
                </select>
              </li>
            ))}
          </ul>
        </section>
      ))}
      <div className="sticky bottom-0 grid gap-3 border-t border-line bg-surface py-4">
        {guessed > 0 && (
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              checked={checked}
              onChange={(event) => setChecked(event.target.checked)}
              className="mt-1 size-5 shrink-0 accent-brand"
            />
            The sheet does not say for {count(guessed, 'dish', 'dishes')} whether it is veg. We guessed from the name,
            marked with "?". I have checked them.
          </label>
        )}
        {error}
        <div className="flex flex-wrap items-center gap-4">
          <Button
            disabled={busy || (guessed > 0 && !checked)}
            onClick={() =>
              run(async () => {
                const body = dishes.map(({ line, food_type_guessed, ...dish }) => dish);
                const result = await api.post<{ added: number; updated: number; codes_skipped: string[] }>(
                  '/menu/import',
                  { dishes: body },
                );
                await refresh();
                onDone(result);
              })
            }
          >
            Import {count(dishes.length, 'dish', 'dishes')}
          </Button>
          <Button look="link" onClick={onBack}>
            Choose another file
          </Button>
        </div>
      </div>
    </div>
  );
}
