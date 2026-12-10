// The first-day checklist: what a restaurant needs before its first evening, worked out
// from what it already has. A sample menu lets an owner try everything before typing.
import { api, Button, Notice } from '@pos/ui';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useBranchId, useFloor, useMenu, useRefresh } from './data.ts';
import { useCan } from './session.ts';
import { SETUP_STEPS, useSetup } from './setup-steps.ts';
import { Loading, PageTitle } from './shell.tsx';

/** A small, typical menu to try the app with. Every category starts with "Sample: ". */
const SAMPLE: [category: string, name: string, food: 'veg' | 'non_veg', rupees: number][] = [
  ['Sample: Starters', 'Paneer Tikka', 'veg', 280],
  ['Sample: Starters', 'Veg Spring Roll', 'veg', 180],
  ['Sample: Starters', 'Chicken 65', 'non_veg', 260],
  ['Sample: Mains', 'Dal Makhani', 'veg', 240],
  ['Sample: Mains', 'Paneer Butter Masala', 'veg', 300],
  ['Sample: Mains', 'Butter Chicken', 'non_veg', 360],
  ['Sample: Mains', 'Veg Biryani', 'veg', 260],
  ['Sample: Breads', 'Butter Naan', 'veg', 60],
  ['Sample: Breads', 'Tandoori Roti', 'veg', 30],
  ['Sample: Drinks', 'Masala Chai', 'veg', 40],
  ['Sample: Drinks', 'Sweet Lassi', 'veg', 90],
  ['Sample: Drinks', 'Fresh Lime Soda', 'veg', 80],
];
const SAMPLE_PREFIX = 'Sample: ';
const SAMPLE_AREA = 'Sample tables';

export function SetupPage() {
  const branchId = useBranchId();
  const can = useCan();
  const query = useSetup();
  const menu = useMenu();
  const floor = useFloor();
  const refresh = useRefresh('setup', 'menu', 'floor');
  const [busy, setBusy] = useState(false);
  const setup = query.data;
  if (!setup) return <Loading query={query} />;
  const tick = async (values: Partial<Record<'no_gst' | 'backup_internet' | 'dismissed', boolean>>) => {
    await api.put('/setup', { branch_id: branchId, ...values });
    await refresh();
  };
  const sampleCategories = menu.data?.categories.filter((c) => c.name.startsWith(SAMPLE_PREFIX)) ?? [];
  const sampleArea = floor.data?.areas.find((a) => a.name === SAMPLE_AREA);
  const hasSample = sampleCategories.length > 0 || Boolean(sampleArea);
  const empty = menu.data?.dishes.length === 0 && floor.data?.tables.length === 0;
  const needed = setup.steps.filter((s) => !s.optional);
  const left = needed.filter((s) => !s.done).length;

  const addSample = async () => {
    setBusy(true);
    try {
      await api.post('/menu/import', {
        dishes: SAMPLE.map(([category, name, food_type, rupees]) => ({
          category,
          name,
          name_hi: null,
          description: null,
          short_code: '',
          food_type,
          variants: [{ name: 'Regular', price_paise: rupees * 100 }],
        })),
      });
      const { area } = await api.post<{ area: { id: string } }>('/areas', { branch_id: branchId, name: SAMPLE_AREA });
      await api.post('/tables', {
        branch_id: branchId,
        area_id: area.id,
        seats: 4,
        labels: ['S1', 'S2', 'S3', 'S4', 'S5', 'S6'],
      });
      await refresh();
    } finally {
      setBusy(false);
    }
  };
  const removeSample = async () => {
    setBusy(true);
    try {
      const ids = new Set(sampleCategories.map((c) => c.id));
      for (const d of menu.data?.dishes.filter((d) => ids.has(d.category_id)) ?? []) {
        await api.delete(`/menu/items/${d.id}`);
      }
      for (const c of sampleCategories) await api.delete(`/menu/categories/${c.id}`);
      if (sampleArea) {
        for (const t of floor.data?.tables.filter((t) => t.area_id === sampleArea.id) ?? []) {
          await api.delete(`/tables/${t.id}`);
        }
        await api.delete(`/areas/${sampleArea.id}`);
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageTitle title="Getting ready" />
      <p className="mb-6 max-w-2xl text-quiet">
        {left
          ? `${needed.length - left} of ${needed.length} steps done. Most restaurants finish in an afternoon.`
          : 'Everything needed is done. The optional steps can wait.'}
      </p>
      {(empty || hasSample) && can('menu.manage') && can('tables.manage') && (
        <section className="mb-8 grid max-w-2xl gap-3 rounded-base border border-line bg-white p-4">
          {hasSample ? (
            <>
              <p>
                <strong>The sample menu and tables are in.</strong> Take orders on tables S1 to S6 and print a bill to
                see how an evening goes. Remove them before your first real evening.
              </p>
              <Button look="plain" className="justify-self-start" disabled={busy} onClick={removeSample}>
                Remove the sample menu and tables
              </Button>
            </>
          ) : (
            <>
              <p>
                <strong>Try it first with a sample menu.</strong> 12 dishes and 6 tables, so you can take an order and
                print a bill in a minute. You can remove them with one tap.
              </p>
              <Button className="justify-self-start" disabled={busy} onClick={addSample}>
                Add the sample menu and tables
              </Button>
            </>
          )}
        </section>
      )}
      <ol className="grid max-w-2xl divide-y divide-line border-y border-line bg-white">
        {setup.steps.map((step) => {
          const s = SETUP_STEPS[step.key];
          return (
            <li key={step.key} className="flex gap-4 px-4 py-4">
              <span
                aria-hidden="true"
                className={`mt-0.5 grid size-7 flex-none place-items-center rounded-full border-2 text-sm font-bold ${
                  step.done ? 'border-brand bg-brand text-white' : 'border-line text-transparent'
                }`}
              >
                ✓
              </span>
              <div className="grid flex-1 gap-1">
                <h2 className="font-semibold">
                  {s.title}
                  {step.optional && <span className="font-normal text-quiet"> (optional)</span>}
                  <span className="sr-only">{step.done ? ', done' : ', not done yet'}</span>
                </h2>
                <p className="text-quiet">{s.text}</p>
                {step.key === 'gst' && !step.done && (
                  <label className="flex min-h-12 items-center gap-3">
                    <input type="checkbox" className="size-5" onChange={(e) => tick({ no_gst: e.target.checked })} />
                    We are not registered for GST
                  </label>
                )}
                {step.key === 'backup_internet' && (
                  <label className="flex min-h-12 items-center gap-3">
                    <input
                      type="checkbox"
                      className="size-5"
                      checked={setup.confirmed.backup_internet}
                      onChange={(e) => tick({ backup_internet: e.target.checked })}
                    />
                    We have one ready
                  </label>
                )}
                {!step.done && s.to && (
                  <Link to={s.to} className="justify-self-start font-semibold text-brand underline underline-offset-4">
                    {s.action}
                  </Link>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      <div className="mt-6 grid max-w-2xl gap-3">
        {setup.confirmed.no_gst && (
          <Notice tone="info">
            Bills print as a receipt, without GST, while you are not registered. Add your GSTIN under Settings, Taxes
            when you register.
          </Notice>
        )}
        {!setup.dismissed && (
          <Button look="plain" className="justify-self-start" onClick={() => tick({ dismissed: true })}>
            Stop showing the reminder
          </Button>
        )}
      </div>
    </>
  );
}
