// The owner's dashboard. It answers four questions in order (docs/architecture/06 §6.4):
// how is today against the same weekday last week, what needs attention now, what is selling,
// and where money may leak. It refreshes itself while open.
import type { Dashboard } from '@pos/contracts';
import { api, formatClock, formatRupees } from '@pos/ui';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useBranchId } from './data.ts';
import { Loading } from './shell.tsx';

const METHODS: Record<string, string> = { cash: 'Cash', upi: 'UPI', card: 'Card', other: 'Other' };
const weekday = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString('en-IN', { weekday: 'long' });
const shortDay = (iso: string) =>
  new Date(`${iso}T12:00:00`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });

export function DashboardPage() {
  const branchId = useBranchId();
  const query = useQuery({
    queryKey: ['dashboard', branchId],
    queryFn: () => api.get<Dashboard>(`/dashboard?branch_id=${branchId}`),
    refetchInterval: 60_000,
  });
  if (!query.data) return <Loading query={query} />;
  const d = query.data;
  return (
    <div className="grid max-w-5xl gap-12">
      <Today d={d} />
      <div className="grid gap-12 lg:grid-cols-2">
        <Attention d={d} />
        <Selling d={d} />
      </div>
      <Leaking d={d} />
      <Payments d={d} />
    </div>
  );
}

function Today({ d }: { d: Dashboard }) {
  const diff = d.today.total_paise - d.last_week.total_paise;
  const day = weekday(d.business_date);
  const compared =
    d.last_week.total_paise === 0
      ? `Nothing was billed by this time last ${day}.`
      : diff === 0
        ? `The same as last ${day} at this time.`
        : `${formatRupees(Math.abs(diff))} ${diff > 0 ? 'more' : 'less'} than last ${day} at this time (${formatRupees(d.last_week.total_paise)}).`;
  return (
    <section aria-labelledby="today" className="grid gap-5">
      <div className="grid gap-1">
        <h1 id="today" className="text-quiet">
          Today, {shortDay(d.business_date)}
        </h1>
        <p className="text-5xl font-semibold tabular-nums tracking-tight">{formatRupees(d.today.total_paise)}</p>
        <p className={diff > 0 && d.last_week.total_paise ? 'text-brand' : 'text-quiet'}>{compared}</p>
      </div>
      <dl className="flex flex-wrap gap-x-10 gap-y-3">
        <Fact term="Bills" value={d.today.bills} />
        <Fact term="Orders" value={d.today.orders} detail={d.today.orders ? `${d.today.qr_orders} by QR` : undefined} />
        <Fact term="Guests" value={d.today.guests} />
        <Fact term="Received" value={formatRupees(d.today.paid_paise)} />
        <Fact
          term="At tables now"
          value={d.open_tables}
          detail={d.open_tables ? `${d.guests_now} guests, ${formatRupees(d.running_paise)} not billed yet` : undefined}
        />
      </dl>
      <Days d={d} />
    </section>
  );
}

function Fact({ term, value, detail }: { term: string; value: string | number; detail?: string }) {
  return (
    <div className="grid">
      <dt className="text-sm text-quiet">{term}</dt>
      <dd className="text-xl font-semibold tabular-nums">{value}</dd>
      {detail && <dd className="text-sm text-quiet">{detail}</dd>}
    </div>
  );
}

/** The last 30 days and today so far: one series, one colour; the best day and today are labelled. */
function Days({ d }: { d: Dashboard }) {
  const [hover, setHover] = useState<number | null>(null);
  const bars = [...d.days, { date: d.business_date, total_paise: d.today.total_paise, bills: d.today.bills }];
  const max = Math.max(...bars.map((b) => b.total_paise), 1);
  const best = bars.reduce((top, b, i) => (b.total_paise > (bars[top]?.total_paise ?? 0) ? i : top), 0);
  const height = 120;
  const slot = 22;
  const bar = slot - 2; // a 2 px gap between bars
  const width = bars.length * slot;
  const y = (paise: number) => height - Math.max(paise ? 2 : 0, Math.round((paise / max) * height));
  const shown = hover ?? null;
  return (
    <figure className="grid gap-2">
      <figcaption className="text-sm text-quiet">
        Billed each day, the last 30 days and today so far.{' '}
        <Link to="/reports" className="underline">
          As a table
        </Link>
      </figcaption>
      <div className="relative overflow-x-auto">
        <svg
          viewBox={`0 -24 ${width} ${height + 44}`}
          width={width}
          height={height + 44}
          role="img"
          aria-label={`Billed each day. Best day ${shortDay(bars[best]?.date ?? d.business_date)}, ${formatRupees(max)}.`}
          onMouseLeave={() => setHover(null)}
        >
          <line x1={0} x2={width} y1={height} y2={height} className="stroke-line" strokeWidth={1} />
          {bars.map((b, i) => {
            const top = y(b.total_paise);
            const x = i * slot;
            const r = Math.min(4, (height - top) / 2);
            const today = i === bars.length - 1;
            return (
              // biome-ignore lint/a11y/noStaticElementInteractions: the figure's label and the table carry the values
              <g key={b.date} onMouseEnter={() => setHover(i)}>
                <rect x={x} y={-24} width={slot} height={height + 44} fill="transparent" />
                {b.total_paise > 0 && (
                  <path
                    d={`M${x},${height} V${top + r} Q${x},${top} ${x + r},${top} H${x + bar - r} Q${x + bar},${top} ${x + bar},${top + r} V${height} Z`}
                    className={today ? 'fill-brand-dark' : 'fill-brand'}
                    opacity={shown === null || shown === i ? 1 : 0.55}
                  />
                )}
                {(i === best || today) && b.total_paise > 0 && (
                  <text
                    x={today ? x + bar : i === 0 ? x : x + bar / 2}
                    y={top - 6}
                    textAnchor={today ? 'end' : i === 0 ? 'start' : 'middle'}
                    className="fill-ink text-[11px] tabular-nums"
                  >
                    {formatRupees(b.total_paise).replace(/\.\d+$/, '')}
                  </text>
                )}
                {(i === 0 || today) && (
                  <text
                    x={today ? x + bar : x}
                    y={height + 16}
                    textAnchor={today ? 'end' : 'start'}
                    className="fill-quiet text-[11px]"
                  >
                    {today ? 'Today' : shortDay(b.date)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
        {shown !== null && bars[shown] && (
          <div
            role="status"
            className="pointer-events-none absolute top-0 rounded-base border border-line bg-white px-3 py-2 text-sm"
            style={{ left: Math.min(shown * slot, width - 160) }}
          >
            <strong>{shortDay(bars[shown].date)}</strong>
            <br />
            {formatRupees(bars[shown].total_paise)}, {bars[shown].bills} {bars[shown].bills === 1 ? 'bill' : 'bills'}
          </div>
        )}
      </div>
    </figure>
  );
}

function Attention({ d }: { d: Dashboard }) {
  const a = d.attention;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const items: { key: string; text: string; to: string; urgent?: boolean }[] = [
    ...(a.waiting_orders
      ? [
          {
            key: 'orders',
            text: `${plural(a.waiting_orders, 'order waits', 'orders wait')} for a waiter`,
            to: '/orders',
            urgent: true,
          },
        ]
      : []),
    ...(a.open_calls
      ? [
          {
            key: 'calls',
            text: `${plural(a.open_calls, 'table is', 'tables are')} calling`,
            to: '/orders',
            urgent: true,
          },
        ]
      : []),
    ...(a.failed_prints
      ? [
          {
            key: 'print',
            text: `${plural(a.failed_prints, 'slip', 'slips')} did not print`,
            to: '/settings/printers',
            urgent: true,
          },
        ]
      : []),
    ...a.unpaid_bills.map((b) => ({
      key: b.id,
      text: `${b.table ? `Table ${b.table}` : b.number}: ${formatRupees(b.due_paise)} still due`,
      to: '/bills',
    })),
    ...(a.old_drawers
      ? [
          {
            key: 'drawer',
            text: `${plural(a.old_drawers, 'cash drawer is', 'cash drawers are')} still open from an earlier day`,
            to: '/shift',
          },
        ]
      : []),
    ...(a.owed_back_paise
      ? [{ key: 'owed', text: `${formatRupees(a.owed_back_paise)} to hand back to guests`, to: '/bills' }]
      : []),
  ];
  return (
    <section aria-labelledby="attention" className="grid content-start gap-3">
      <h2 id="attention" className="text-lg font-semibold">
        Needs attention now
      </h2>
      {items.length === 0 ? (
        <p className="text-quiet">Nothing needs you right now.</p>
      ) : (
        <ul className="divide-y divide-line border-y border-line bg-white">
          {items.map((item) => (
            <li key={item.key}>
              <Link
                to={item.to}
                className={`flex min-h-12 items-center px-4 hover:bg-brand-soft ${item.urgent ? 'font-medium text-wait' : ''}`}
              >
                {item.text}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Selling({ d }: { d: Dashboard }) {
  const most = Math.max(...d.selling.map((s) => s.quantity), 1);
  return (
    <section aria-labelledby="selling" className="grid content-start gap-3">
      <h2 id="selling" className="text-lg font-semibold">
        Selling today
      </h2>
      {d.selling.length === 0 ? (
        <p className="text-quiet">Nothing ordered yet today.</p>
      ) : (
        <ol className="grid gap-3">
          {d.selling.map((s) => (
            <li key={s.name} className="grid grid-cols-[1fr_auto] items-baseline gap-x-4">
              <span className="truncate">{s.name}</span>
              <span className="tabular-nums">
                {s.quantity} <span className="text-quiet">({formatRupees(s.paise)})</span>
              </span>
              <span
                aria-hidden
                className="col-span-2 mt-1 h-1.5 rounded-r-sm bg-brand"
                style={{ width: `${Math.max(4, (s.quantity / most) * 100)}%` }}
              />
            </li>
          ))}
        </ol>
      )}
      <Link to="/reports" className="text-sm underline">
        Every dish, any day
      </Link>
    </section>
  );
}

function Leaking({ d }: { d: Dashboard }) {
  const l = d.leaking;
  const rows: [string, string, number][] = [
    ['Bills voided', l.voids ? `${l.voids}, ${formatRupees(l.voids_paise)}` : '–', l.voids],
    ['Discounts given', l.discounts_paise ? formatRupees(l.discounts_paise) : '–', l.discounts_paise],
    [
      'Dishes taken back after cooking started',
      l.cancelled_after_start ? `${l.cancelled_after_start}, ${formatRupees(l.cancelled_after_start_paise)}` : '–',
      l.cancelled_after_start,
    ],
    ['Tables closed without payment', l.unpaid_closes ? String(l.unpaid_closes) : '–', l.unpaid_closes],
    [
      'Dishes given back on credit notes',
      l.credit_notes_paise ? formatRupees(l.credit_notes_paise) : '–',
      l.credit_notes_paise,
    ],
    ['Bills printed again', l.reprints ? String(l.reprints) : '–', l.reprints],
  ];
  return (
    <section aria-labelledby="leaking" className="grid gap-3">
      <h2 id="leaking" className="text-lg font-semibold">
        Where money may leak today
      </h2>
      <dl className="grid max-w-2xl divide-y divide-line border-y border-line bg-white">
        {rows.map(([term, value, n]) => (
          <div key={term} className="flex min-h-12 items-center justify-between gap-4 px-4">
            <dt className={n ? '' : 'text-quiet'}>{term}</dt>
            <dd className={`tabular-nums ${n ? 'font-medium' : 'text-quiet'}`}>{value}</dd>
          </div>
        ))}
      </dl>
      <a href="/reports?report=leakage" className="text-sm underline">
        Who, when and why: the leakage report
      </a>
    </section>
  );
}

function Payments({ d }: { d: Dashboard }) {
  if (!d.recent_payments.length) return null;
  return (
    <section aria-labelledby="payments" className="grid gap-3">
      <h2 id="payments" className="text-lg font-semibold">
        Latest payments
      </h2>
      <table className="max-w-2xl border-y border-line bg-white text-left">
        <tbody className="divide-y divide-line">
          {d.recent_payments.map((p) => (
            <tr key={p.id}>
              <td className="px-4 py-2 text-quiet tabular-nums">{formatClock(p.at)}</td>
              <td className="px-4 py-2">{p.table ? `Table ${p.table}` : ''}</td>
              <td className="px-4 py-2">{METHODS[p.method] ?? p.method}</td>
              <td className="px-4 py-2 text-right tabular-nums">{formatRupees(p.amount_paise)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
