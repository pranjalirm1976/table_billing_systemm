// Every restaurant, and one restaurant's profile: how far it has come, what it paid, and
// what it asked. Never its sales: Super Admin cannot read them.
import type { Plan, PlatformProfile, PlatformRestaurant } from '@pos/contracts';
import { api, Button, Dialog, Field, Form, formatDate, formatRupees, formatTime, Notice, Select } from '@pos/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useDeferredValue, useState } from 'react';
import { type Admin, Block, Failed, RestaurantStatus, Rows, STATUS, Table } from './parts.tsx';
import { Thread, TicketList } from './work.tsx';

const FILTERS: Record<string, string> = {
  '': 'All',
  ending: 'Ending this week',
  trialing: 'Trial',
  active: 'Paid',
  past_due: 'Overdue',
  restricted: 'Ended',
  suspended: 'Suspended',
};

export function Restaurants({ onOpen }: { onOpen: (id: string) => void }) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  const term = useDeferredValue(search);
  const list = useQuery({
    queryKey: ['restaurants', term, filter],
    queryFn: () =>
      api.get<{ restaurants: PlatformRestaurant[] }>(
        `/platform/restaurants?search=${encodeURIComponent(term)}${filter ? `&filter=${filter}` : ''}`,
      ),
    placeholderData: (previous) => previous,
  });
  const restaurants = list.data?.restaurants ?? [];
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-end gap-4">
        <input
          type="search"
          aria-label="Search by name"
          placeholder="Search by name"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="min-h-12 w-full max-w-sm rounded-base border border-line bg-white px-3"
        />
        <label className="grid gap-1 text-sm text-quiet">
          Show
          <select
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            className="min-h-12 rounded-base border border-line bg-white px-3 text-base text-ink"
          >
            {Object.entries(FILTERS).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {list.error && <Notice tone="late">{list.error.message}</Notice>}
      {list.data && !restaurants.length && (
        <p className="text-quiet">{term || filter ? 'Nothing matches.' : 'No restaurant has signed up yet.'}</p>
      )}
      {restaurants.length > 0 && (
        <Table
          head={['Name', 'Plan', 'Status', 'Ends', 'Joined']}
          rows={restaurants.map((r) => [
            <button
              key="name"
              type="button"
              onClick={() => onOpen(r.id)}
              className="min-h-12 text-left font-semibold underline-offset-4 hover:underline"
            >
              {r.name}
            </button>,
            r.plan_name,
            <RestaurantStatus key="status" restaurant={r} />,
            r.current_period_end && formatDate(r.current_period_end),
            formatDate(r.created_at),
          ])}
        />
      )}
    </div>
  );
}

const STEPS = [
  ['dishes', 'Menu added'],
  ['tables', 'Tables added'],
  ['devices', 'A device connected'],
  ['first_order_at', 'First order'],
  ['first_bill_at', 'First bill'],
] as const;

export function Profile({ id, admin, onBack }: { id: string; admin: Admin; onBack: () => void }) {
  const queries = useQueryClient();
  const query = useQuery({
    queryKey: ['profile', id],
    queryFn: () => api.get<PlatformProfile>(`/platform/restaurants/${id}`),
  });
  const [dialog, setDialog] = useState<'plan' | 'payment' | 'look' | null>(null);
  const [ticket, setTicket] = useState<string | null>(null);
  const saved = async () => {
    setDialog(null);
    await Promise.all(['profile', 'restaurants', 'today'].map((key) => queries.invalidateQueries({ queryKey: [key] })));
  };
  const profile = query.data;
  if (!profile) return <Failed error={query.error} />;
  const { restaurant: r, onboarding: o } = profile;
  const active = profile.access.find((g) => g.active);
  const usage = profile.usage.reduce(
    (sum, day) => ({
      orders: sum.orders + day.orders,
      qr: sum.qr + day.qr_orders,
      bills: sum.bills + day.bills,
      days: sum.days + (day.orders > 0 ? 1 : 0),
    }),
    { orders: 0, qr: 0, bills: 0, days: 0 },
  );

  return (
    <div className="grid gap-8">
      <div>
        <Button look="plain" onClick={onBack}>
          All restaurants
        </Button>
        <h2 className="mt-2 text-2xl font-semibold">{r.name}</h2>
        <p className="text-quiet">
          {r.plan_name}, <RestaurantStatus restaurant={r} />
          {r.current_period_end && ` until ${formatDate(r.current_period_end)}`}. Joined {formatDate(r.created_at)}.
        </p>
        {admin.level === 'owner' && (
          <div className="mt-3 flex flex-wrap gap-2">
            <Button onClick={() => setDialog('payment')}>Record a payment</Button>
            <Button look="plain" onClick={() => setDialog('plan')}>
              Change plan or status
            </Button>
          </div>
        )}
      </div>

      <div className="grid gap-8 lg:grid-cols-2">
        <Block title="Owner">
          <p>
            {o.owner_name ?? 'No owner'}
            {o.owner_email && (
              <a className="block underline" href={`mailto:${o.owner_email}`}>
                {o.owner_email}
              </a>
            )}
            {o.owner_phone && (
              <a className="block underline" href={`tel:${o.owner_phone}`}>
                {o.owner_phone}
              </a>
            )}
          </p>
        </Block>
        <Block title="Setup">
          <ul className="grid gap-1">
            {STEPS.map(([key, label]) => {
              const done = typeof o[key] === 'number' ? (o[key] as number) > 0 : Boolean(o[key]);
              return (
                <li key={key} className={done ? '' : 'text-quiet'}>
                  {done ? '✓' : '○'} {label}
                  {key === 'first_bill_at' && o.first_bill_at && `, ${formatDate(o.first_bill_at)}`}
                </li>
              );
            })}
          </ul>
          <p className="text-sm text-quiet">
            {o.dishes} dishes, {o.tables} tables, {o.staff} staff, {o.devices} devices.
            {o.last_order_at && ` Last order ${formatTime(o.last_order_at)}.`}
          </p>
        </Block>
        <Block title="Last 30 days">
          <p>
            Open on {usage.days} {usage.days === 1 ? 'day' : 'days'}: {usage.orders} orders ({usage.qr} by QR),{' '}
            {usage.bills} bills.
          </p>
          <p className="text-sm text-quiet">Counted each night for days that have closed.</p>
        </Block>
        <Block
          title="Support access"
          action={
            active && (
              <Button look="plain" onClick={() => setDialog('look')}>
                Look now
              </Button>
            )
          }
        >
          {active ? (
            <p>
              Allowed until {formatTime(active.expires_at)}, for “{active.reason}”.
            </p>
          ) : (
            <p className="text-quiet">
              Not allowed now. The owner can allow it under Settings, Help, for up to 24 hours.
            </p>
          )}
        </Block>
        <Block title="Questions">
          <TicketList tickets={profile.tickets} onOpen={setTicket} empty="No questions yet." />
        </Block>
        <Block title="Payments">
          <Rows empty="No payments yet.">
            {profile.payments.map((p) => (
              <li key={p.id} className="flex flex-wrap justify-between gap-x-4 px-4 py-2">
                <span>
                  {formatDate(p.period_start)} to {formatDate(p.period_end)}
                  <span className="block text-sm text-quiet">
                    {formatDate(p.created_at)}
                    {p.method && `, ${p.method.replace('_', ' ')}`}
                    {p.reference && `, ${p.reference}`}
                  </span>
                </span>
                <span className="tabular-nums">{formatRupees(p.amount_paise + p.tax_paise)}</span>
              </li>
            ))}
          </Rows>
        </Block>
        <Block title="Reminders">
          <Rows empty="No reminders yet.">
            {profile.reminders.map((m) => (
              <li key={m.id} className="px-4 py-2">
                {m.subject}
                <span className="block text-sm text-quiet">
                  {m.sent_at ? `Sent ${formatTime(m.sent_at)}` : (m.error ?? 'Not sent yet')}
                </span>
              </li>
            ))}
          </Rows>
        </Block>
      </div>

      {dialog === 'plan' && (
        <Dialog title={`Plan of ${r.name}`} onClose={() => setDialog(null)}>
          <Manage restaurant={r} onSaved={saved} />
        </Dialog>
      )}
      {dialog === 'payment' && (
        <Dialog title={`Payment from ${r.name}`} onClose={() => setDialog(null)}>
          <Payment restaurant={r} onSaved={saved} />
        </Dialog>
      )}
      {dialog === 'look' && (
        <Dialog title={`History of ${r.name}`} onClose={() => setDialog(null)}>
          <SupportView id={r.id} />
        </Dialog>
      )}
      {ticket && <Thread id={ticket} onClose={() => setTicket(null)} />}
    </div>
  );
}

function usePlans() {
  return useQuery({ queryKey: ['plans'], queryFn: () => api.get<{ plans: Plan[] }>('/platform/plans') });
}

const indiaDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : '';
const endOfDay = (date: string) => (date ? `${date}T23:59:59+05:30` : '');

function Payment({ restaurant, onSaved }: { restaurant: PlatformRestaurant; onSaved: () => void }) {
  const plans = usePlans();
  if (!plans.data) return <Failed error={plans.error} />;
  const from = Math.max(Date.parse(restaurant.current_period_end ?? '') || 0, Date.now());
  return (
    <Form
      submit="Record payment"
      onSubmit={async (values) => {
        const rupees = (name: string) => Math.round(Number(values[name] || 0) * 100);
        await api.post(`/platform/restaurants/${restaurant.id}/payments`, {
          plan_key: values.plan_key,
          interval: values.interval,
          amount_paise: rupees('amount'),
          tax_paise: rupees('tax'),
          method: values.method,
          reference: values.reference || null,
          period_end: endOfDay(values.end ?? ''),
        });
        onSaved();
      }}
    >
      <Select label="Plan" name="plan_key" defaultValue={restaurant.plan_key ?? ''}>
        {plans.data.plans.map((p) => (
          <option key={p.key} value={p.key}>
            {p.name}, {formatRupees(p.monthly_paise)} a month or {formatRupees(p.annual_paise)} a year
          </option>
        ))}
      </Select>
      <div className="grid grid-cols-2 gap-4">
        <Select label="For" name="interval" defaultValue="year">
          <option value="month">A month</option>
          <option value="year">A year</option>
        </Select>
        <Field
          label="Paid until"
          name="end"
          type="date"
          defaultValue={indiaDate(new Date(from + 365 * 86_400_000).toISOString())}
          hint={`Runs on from ${formatDate(new Date(from).toISOString())}`}
        />
      </div>
      <div className="grid grid-cols-2 gap-4">
        <Field label="Amount, ₹" name="amount" inputMode="decimal" hint="Before GST" />
        <Field label="GST, ₹" name="tax" inputMode="decimal" />
      </div>
      <div className="grid grid-cols-2 gap-4">
        <Select label="Paid by" name="method" defaultValue="upi">
          <option value="upi">UPI</option>
          <option value="bank_transfer">Bank transfer</option>
          <option value="card">Card</option>
          <option value="cheque">Cheque</option>
          <option value="cash">Cash</option>
        </Select>
        <Field label="Reference" name="reference" hint="UTR or cheque number" autoComplete="off" />
      </div>
    </Form>
  );
}

function Manage({ restaurant, onSaved }: { restaurant: PlatformRestaurant; onSaved: () => void }) {
  const plans = usePlans();
  const suspended = restaurant.status === 'suspended';
  if (!plans.data) return <Failed error={plans.error} />;
  return (
    <div className="grid gap-6">
      <Form
        submit="Save plan"
        onSubmit={async (values) => {
          await api.put(`/platform/restaurants/${restaurant.id}/subscription`, {
            plan_key: values.plan_key,
            status: values.status,
            interval: values.interval || null,
            current_period_end: endOfDay(values.end ?? ''),
            reason: values.reason,
          });
          onSaved();
        }}
      >
        <Notice tone="info">For a renewal that was paid, use Record a payment: it keeps the receipt.</Notice>
        <Select label="Plan" name="plan_key" defaultValue={restaurant.plan_key ?? ''}>
          {plans.data.plans.map((p) => (
            <option key={p.key} value={p.key}>
              {p.name}
            </option>
          ))}
        </Select>
        <div className="grid grid-cols-2 gap-4">
          <Select label="Status" name="status" defaultValue={restaurant.subscription_status ?? 'active'}>
            {Object.entries(STATUS).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </Select>
          <Select label="Paid" name="interval" defaultValue={restaurant.interval ?? ''}>
            <option value="">Not yet</option>
            <option value="month">Monthly</option>
            <option value="year">Yearly</option>
          </Select>
        </div>
        <Field label="Last day" name="end" type="date" defaultValue={indiaDate(restaurant.current_period_end)} />
        <Field label="Reason" name="reason" hint="The owner sees this in their history." autoComplete="off" />
      </Form>
      <div className="border-t border-line pt-4">
        <Form
          look={suspended ? 'primary' : 'danger'}
          submit={suspended ? `Reactivate ${restaurant.name}` : `Suspend ${restaurant.name}`}
          onSubmit={async ({ reason }) => {
            await api.put(`/platform/restaurants/${restaurant.id}/status`, {
              status: suspended ? 'active' : 'suspended',
              reason,
            });
            onSaved();
          }}
        >
          {!suspended && (
            <Notice tone="late">
              Suspending stops the restaurant at once, even during service. For unpaid bills, set the status to Ended
              instead.
            </Notice>
          )}
          <Field label="Reason" name="reason" hint="The owner sees this in their history." autoComplete="off" />
        </Form>
      </div>
    </div>
  );
}

type SupportEntry = { created_at: string; actor: string; action: string; entity_type: string; reason: string | null };

function SupportView({ id }: { id: string }) {
  // Each look is written into the restaurant's own history, so it is asked for, not kept fresh.
  const query = useQuery({
    queryKey: ['support-view', id],
    queryFn: () => api.get<{ entries: SupportEntry[] }>(`/platform/restaurants/${id}/support-view`),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  });
  if (!query.data) return <Failed error={query.error} />;
  return (
    <div className="max-h-[60vh] overflow-y-auto">
      <Table
        head={['When', 'Who', 'What', 'Reason']}
        rows={query.data.entries.map((e) => [formatTime(e.created_at), e.actor, e.action, e.reason ?? ''])}
      />
    </div>
  );
}
