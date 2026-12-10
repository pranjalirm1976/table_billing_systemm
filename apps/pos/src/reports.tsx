// Reports for the owner and the manager: choose what and which days, read it, or take it to a
// spreadsheet. Every figure comes from the bills themselves; the server does the adding up.
import type { Report, ReportCell, ReportColumn, ReportName } from '@pos/contracts';
import { REPORTS } from '@pos/contracts/values';
import { api, apiUrl, formatRupees, formatTime, Notice } from '@pos/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { addDays, useBranchId, useBusinessDate } from './data.ts';
import { useMe } from './session.ts';
import { Loading, PageTitle } from './shell.tsx';

const NAMES: Record<ReportName, string> = {
  sales: 'Sales',
  items: 'Dishes',
  hours: 'Hours',
  tables: 'Tables',
  staff: 'Staff',
  payments: 'Payments',
  discounts: 'Discounts',
  sources: 'QR and waiter',
  gst: 'GST',
  leakage: 'Leakage',
  feedback: 'Feedback',
};

type Range = { from: string; to: string };

function presets(today: string): { label: string; range: Range }[] {
  const month = today.slice(0, 8);
  const lastMonthEnd = addDays(`${month}01`, -1);
  return [
    { label: 'Today', range: { from: today, to: today } },
    { label: 'Yesterday', range: { from: addDays(today, -1), to: addDays(today, -1) } },
    { label: 'Last 7 days', range: { from: addDays(today, -6), to: today } },
    { label: 'This month', range: { from: `${month}01`, to: today } },
    { label: 'Last month', range: { from: `${lastMonthEnd.slice(0, 8)}01`, to: lastMonthEnd } },
  ];
}

const shown = (): ReportName => {
  const asked = new URLSearchParams(window.location.search).get('report');
  return REPORTS.find((r) => r === asked) ?? 'sales';
};

export function ReportsPage() {
  const branchId = useBranchId();
  const today = useBusinessDate();
  const [name, setName] = useState<ReportName>(shown);
  const [range, setRange] = useState<Range>({ from: today, to: today });
  const choose = (next: ReportName) => {
    setName(next);
    window.history.replaceState(null, '', `?report=${next}`);
  };
  const path = `/reports/${name}?branch_id=${branchId}&from=${range.from}&to=${range.to}`;
  // Sales and GST come with every plan; the others with Professional and up.
  const open = Boolean(useMe().subscription.entitlements.all_reports) || name === 'sales' || name === 'gst';
  const query = useQuery({ queryKey: ['report', path], queryFn: () => api.get<Report>(path), enabled: open });

  return (
    <>
      <PageTitle
        title="Reports"
        action={
          open && (
            <a
              href={apiUrl(`${path}&format=csv`)}
              className="inline-flex min-h-12 items-center rounded-base border border-line bg-white px-4 font-medium hover:bg-brand-soft"
            >
              Download spreadsheet
            </a>
          )
        }
      />
      <nav aria-label="Reports" className="-mx-1 mb-4 flex flex-wrap gap-1">
        {REPORTS.map((r) => (
          <button
            key={r}
            type="button"
            aria-pressed={r === name}
            onClick={() => choose(r)}
            className="min-h-12 rounded-base px-4 font-medium text-quiet hover:bg-brand-soft aria-pressed:bg-ink aria-pressed:text-white"
          >
            {NAMES[r]}
          </button>
        ))}
      </nav>
      <Days today={today} range={range} onChange={setRange} />
      {!open ? (
        <Notice tone="wait">
          The {NAMES[name].toLowerCase()} report is part of the Professional plan. Sales and GST are in every plan. To
          change your plan, see Settings, Plan.
        </Notice>
      ) : query.data ? (
        <ReportView report={query.data} />
      ) : (
        <Loading query={query} />
      )}
    </>
  );
}

function Days({ today, range, onChange }: { today: string; range: Range; onChange: (range: Range) => void }) {
  const choices = presets(today);
  const current = choices.find((c) => c.range.from === range.from && c.range.to === range.to);
  return (
    <fieldset className="mb-8 flex flex-wrap items-end gap-2 border-b border-line pb-6">
      <legend className="sr-only">Which days</legend>
      {choices.map((c) => (
        <button
          key={c.label}
          type="button"
          aria-pressed={c === current}
          onClick={() => onChange(c.range)}
          className="min-h-12 rounded-base border border-line bg-white px-4 hover:bg-brand-soft aria-pressed:border-brand aria-pressed:bg-brand-soft aria-pressed:font-medium"
        >
          {c.label}
        </button>
      ))}
      <label className="ml-2 grid gap-1 text-sm text-quiet">
        From
        <input
          type="date"
          value={range.from}
          max={range.to}
          onChange={(e) => e.target.value && onChange({ ...range, from: e.target.value })}
          className="min-h-12 rounded-base border border-line bg-white px-3 text-base text-ink"
        />
      </label>
      <label className="grid gap-1 text-sm text-quiet">
        To
        <input
          type="date"
          value={range.to}
          min={range.from}
          max={today}
          onChange={(e) => e.target.value && onChange({ ...range, to: e.target.value })}
          className="min-h-12 rounded-base border border-line bg-white px-3 text-base text-ink"
        />
      </label>
    </fieldset>
  );
}

const NUMERIC = new Set<ReportColumn['kind']>(['int', 'paise', 'percent', 'minutes', 'rating']);

function show(value: ReportCell, kind: ReportColumn['kind']): string {
  if (value === null || value === undefined || value === '') return '–';
  if (typeof value === 'string' && !NUMERIC.has(kind)) {
    if (kind === 'time') return formatTime(value);
    if (kind === 'date') {
      return new Date(`${value}T12:00:00`).toLocaleDateString('en-IN', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
      });
    }
    return value;
  }
  const n = Number(value);
  // Paise always as two digits once there are any: ₹67.20, not ₹67.2.
  if (kind === 'paise') {
    return n % 100
      ? (n / 100).toLocaleString('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2 })
      : formatRupees(n);
  }
  if (kind === 'percent') return `${n}%`;
  if (kind === 'minutes') return `${n} min`;
  if (kind === 'rating') return `${n} ★`;
  return n.toLocaleString('en-IN');
}

export function ReportView({ report }: { report: Report }) {
  return (
    <div className="grid gap-10">
      {report.sections.map((s) => (
        <section
          key={s.title}
          aria-labelledby={`report-${s.title.toLowerCase().replace(/\W+/g, '-')}`}
          className="grid gap-3"
        >
          <h2 id={`report-${s.title.toLowerCase().replace(/\W+/g, '-')}`} className="text-lg font-semibold">
            {s.title}
          </h2>
          {s.note && <p className="max-w-prose text-sm text-quiet">{s.note}</p>}
          {s.rows.length === 0 ? (
            <p className="text-quiet">Nothing in these days.</p>
          ) : (
            <div className="overflow-x-auto border-y border-line bg-white">
              <table className="w-full min-w-max text-left">
                <thead className="text-sm text-quiet">
                  <tr>
                    {s.columns.map((col) => (
                      <th
                        key={col.key}
                        scope="col"
                        className={`px-3 py-2 font-medium ${NUMERIC.has(col.kind) ? 'text-right' : ''}`}
                      >
                        {col.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {s.rows.map((row, i) => (
                    // Report rows have no id of their own; their order is the report's.
                    <tr key={i}>
                      {s.columns.map((col) => (
                        <td
                          key={col.key}
                          className={`px-3 py-2 ${NUMERIC.has(col.kind) ? 'text-right tabular-nums' : ''} ${
                            col.key === 'comment' || col.key === 'reason' ? 'max-w-sm whitespace-normal' : ''
                          }`}
                        >
                          {show(row[col.key] ?? null, col.kind)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
                {s.total && s.rows.length > 1 && (
                  <tfoot className="border-t-2 border-ink font-semibold">
                    <tr>
                      {s.columns.map((col, i) => (
                        <td
                          key={col.key}
                          className={`px-3 py-2 ${NUMERIC.has(col.kind) ? 'text-right tabular-nums' : ''}`}
                        >
                          {i === 0
                            ? 'Total'
                            : col.key in (s.total ?? {})
                              ? show(s.total?.[col.key] ?? null, col.kind)
                              : ''}
                        </td>
                      ))}
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          )}
        </section>
      ))}
    </div>
  );
}
