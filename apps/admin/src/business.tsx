// The platform as a business: plans and their versions, revenue and use, and what Super
// Admin itself changed.
import type { PlatformAnalytics, PlatformAuditEntry, PlatformPlan } from '@pos/contracts';
import { api, Button, Dialog, Field, Form, formatDate, formatRupees, formatTime } from '@pos/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { type Admin, Block, Failed, Table } from './parts.tsx';

const ENTITLEMENTS: Record<string, string> = {
  max_devices: 'Devices',
  qr_ordering: 'QR ordering',
  kitchen_display: 'Kitchen screen',
  gateway_payments: 'Payment gateway',
  all_reports: 'Every report',
};
const showValue = (value: boolean | number | undefined) =>
  typeof value === 'number' ? String(value) : value ? 'Yes' : 'No';

export function Plans({ admin }: { admin: Admin }) {
  const queries = useQueryClient();
  const query = useQuery({
    queryKey: ['plan-versions'],
    queryFn: () => api.get<{ plans: PlatformPlan[] }>('/platform/plan-versions'),
  });
  const [editing, setEditing] = useState<PlatformPlan | null>(null);
  if (!query.data) return <Failed error={query.error} />;
  const keys = [...new Set(query.data.plans.map((p) => p.key))];
  return (
    <div className="grid gap-8">
      <p className="max-w-2xl text-quiet">
        A price change is a new version. Restaurants keep the version they are on until they change plan; new sign-ups
        and renewals to another plan get the latest.
      </p>
      {keys.map((key) => {
        const versions = query.data.plans.filter((p) => p.key === key);
        const latest = versions[0] as PlatformPlan;
        return (
          <Block
            key={key}
            title={latest.name}
            action={
              admin.level === 'owner' && (
                <Button look="plain" onClick={() => setEditing(latest)}>
                  New version
                </Button>
              )
            }
          >
            <Table
              head={['Version', 'A month', 'A year', ...Object.values(ENTITLEMENTS), 'Restaurants']}
              rows={versions.map((p) => [
                `${p.version}, ${formatDate(p.created_at)}`,
                formatRupees(p.monthly_paise),
                formatRupees(p.annual_paise),
                ...Object.keys(ENTITLEMENTS).map((k) => showValue(p.entitlements[k])),
                p.restaurants,
              ])}
            />
          </Block>
        );
      })}
      {editing && (
        <Dialog title={`New version of ${editing.name}`} onClose={() => setEditing(null)}>
          <Form
            submit="Add version"
            onSubmit={async (values) => {
              const entitlements = Object.fromEntries(
                Object.keys(ENTITLEMENTS).map((k) => [
                  k,
                  k === 'max_devices' ? Number(values[k] || 0) : values[k] === 'on',
                ]),
              );
              await api.post(`/platform/plans/${editing.key}/versions`, {
                name: values.name,
                monthly_paise: Math.round(Number(values.monthly || 0) * 100),
                annual_paise: Math.round(Number(values.annual || 0) * 100),
                entitlements,
              });
              setEditing(null);
              await queries.invalidateQueries({ queryKey: ['plan-versions'] });
              await queries.invalidateQueries({ queryKey: ['plans'] });
            }}
          >
            <Field label="Name" name="name" defaultValue={editing.name} />
            <div className="grid grid-cols-2 gap-4">
              <Field label="A month, ₹" name="monthly" inputMode="decimal" defaultValue={editing.monthly_paise / 100} />
              <Field label="A year, ₹" name="annual" inputMode="decimal" defaultValue={editing.annual_paise / 100} />
            </div>
            <Field
              label="Devices"
              name="max_devices"
              inputMode="numeric"
              defaultValue={String(editing.entitlements.max_devices ?? 0)}
            />
            <fieldset className="grid gap-2">
              <legend className="mb-1 font-medium">Included</legend>
              {Object.entries(ENTITLEMENTS)
                .filter(([k]) => k !== 'max_devices')
                .map(([k, label]) => (
                  <label key={k} className="flex min-h-12 items-center gap-3">
                    <input
                      type="checkbox"
                      name={k}
                      defaultChecked={Boolean(editing.entitlements[k])}
                      className="size-5"
                    />
                    {label}
                  </label>
                ))}
            </fieldset>
          </Form>
        </Dialog>
      )}
    </div>
  );
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const month = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

export function Analytics() {
  const query = useQuery({ queryKey: ['analytics'], queryFn: () => api.get<PlatformAnalytics>('/platform/analytics') });
  const a = query.data;
  if (!a) return <Failed error={query.error} />;
  const count = (status: string) => a.by_status.find((s) => s.status === status)?.count ?? 0;
  const yesterday = a.usage.at(-1);
  // The months that have any of the three, newest first.
  const months = [...new Set([...a.signups, ...a.conversion, ...a.collected].map((m) => m.month))].sort().reverse();
  return (
    <div className="grid gap-8">
      <dl className="grid grid-cols-2 gap-4 md:grid-cols-4">
        {[
          ['Monthly revenue', formatRupees(a.mrr_paise), 'Yearly plans as a twelfth'],
          ['Paying', String(count('active')), `${count('past_due')} overdue`],
          ['On trial', String(count('trialing')), `${count('restricted')} ended`],
          [
            'Open yesterday',
            String(yesterday?.restaurants ?? 0),
            yesterday ? `${yesterday.orders} orders, ${yesterday.bills} bills` : 'No closed day yet',
          ],
        ].map(([label, value, note]) => (
          <div key={label} className="grid gap-1 border-t-2 border-ink pt-3">
            <dt className="text-sm text-quiet">{label}</dt>
            <dd className="text-3xl font-semibold tabular-nums">{value}</dd>
            <dd className="text-sm text-quiet">{note}</dd>
          </div>
        ))}
      </dl>
      <Block title="By plan">
        <Table
          head={['Plan', 'Restaurants', 'Monthly revenue']}
          rows={a.by_plan.map((p) => [p.plan_name, p.count, formatRupees(p.mrr_paise)])}
        />
      </Block>
      <Block title="By month">
        <Table
          head={['Month', 'Joined', 'Past trial', 'Paid since', 'Collected']}
          rows={months.map((m) => {
            const c = a.conversion.find((x) => x.month === m);
            return [
              month(m),
              a.signups.find((x) => x.month === m)?.count ?? 0,
              c?.ended ?? '',
              c ? `${c.paid} (${c.ended ? Math.round((100 * c.paid) / c.ended) : 0}%)` : '',
              formatRupees(a.collected.find((x) => x.month === m)?.amount_paise ?? 0),
            ];
          })}
        />
      </Block>
      <Block title="Last 30 days">
        <Table
          head={['Day', 'Restaurants open', 'Orders', 'By QR', 'Bills']}
          rows={[...a.usage].reverse().map((d) => [formatDate(d.date), d.restaurants, d.orders, d.qr_orders, d.bills])}
        />
      </Block>
    </div>
  );
}

const ACTIONS: Record<string, string> = {
  'subscription.changed': 'Changed the plan',
  'subscription.paid': 'Recorded a payment',
  'restaurant.suspended': 'Suspended',
  'restaurant.reactivated': 'Reactivated',
  'support.viewed': 'Looked at the history',
};

export function Audit() {
  const query = useQuery({
    queryKey: ['audit'],
    queryFn: () => api.get<{ entries: PlatformAuditEntry[] }>('/platform/audit'),
  });
  if (!query.data) return <Failed error={query.error} />;
  return (
    <div className="grid gap-4">
      <p className="max-w-2xl text-quiet">
        Everything Super Admin did to a restaurant. Each entry is also in that restaurant's own history.
      </p>
      <Table
        head={['When', 'Who', 'Restaurant', 'What', 'Reason']}
        rows={query.data.entries.map((e) => [
          formatTime(e.created_at),
          e.admin ?? '',
          e.restaurant_name ?? '',
          ACTIONS[e.action] ?? e.action,
          e.reason ?? '',
        ])}
      />
    </div>
  );
}
