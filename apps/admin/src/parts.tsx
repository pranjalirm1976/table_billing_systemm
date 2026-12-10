// Small pieces every Super Admin page uses.
import type { PlatformRestaurant } from '@pos/contracts';
import { Notice } from '@pos/ui';
import type { ReactNode } from 'react';

export type Admin = { full_name: string; email: string; level: string };

export const STATUS: Record<string, string> = {
  trialing: 'Trial',
  active: 'Paid',
  past_due: 'Overdue',
  restricted: 'Ended',
};

export function RestaurantStatus({ restaurant }: { restaurant: PlatformRestaurant }) {
  if (restaurant.status !== 'active') return <strong className="text-late">Suspended</strong>;
  const status = restaurant.subscription_status ?? '';
  return <span className={status === 'past_due' ? 'font-semibold text-wait' : ''}>{STATUS[status] ?? 'No plan'}</span>;
}

/** Days from now until a date: negative when it has passed. */
export const daysUntil = (iso: string) => Math.ceil((Date.parse(iso) - Date.now()) / 86_400_000);

export function Block({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const id = `block-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  return (
    <section aria-labelledby={id} className="grid content-start gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id={id} className="text-lg font-semibold">
          {title}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function Rows({ children, empty }: { children: ReactNode[]; empty: string }) {
  if (!children.length) return <p className="text-quiet">{empty}</p>;
  return <ul className="divide-y divide-line border-y border-line bg-white">{children}</ul>;
}

export function Failed({ error }: { error: Error | null }) {
  return error ? <Notice tone="late">{error.message}</Notice> : <p className="text-quiet">Loading</p>;
}

/** A table whose first column names the row. */
export function Table({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <div className="overflow-x-auto border-y border-line bg-white">
      <table className="w-full min-w-max text-left tabular-nums">
        <thead className="border-b border-line text-sm text-quiet">
          <tr>
            {head.map((h, i) => (
              <th key={h || i} scope="col" className={`px-4 py-2 font-medium ${i ? 'text-right' : ''}`}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((row, r) => (
            <tr key={r}>
              {row.map((cell, i) =>
                i === 0 ? (
                  <th key={0} scope="row" className="px-4 py-2 font-medium">
                    {cell}
                  </th>
                ) : (
                  <td key={i} className="px-4 py-2 text-right">
                    {cell}
                  </td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
