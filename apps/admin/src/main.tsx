import '@pos/ui/styles.css';
import type { Plan, PlatformRestaurant } from '@pos/contracts';
import {
  api,
  Button,
  Dialog,
  Entrance,
  Field,
  Form,
  formatDate,
  formatRupees,
  Notice,
  RequestError,
  Select,
  TwoStepSetup,
} from '@pos/ui';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { StrictMode, useDeferredValue, useState } from 'react';
import { createRoot } from 'react-dom/client';

type Admin = { full_name: string; email: string; level: string };

function App() {
  const queries = useQueryClient();
  const me = useQuery({
    queryKey: ['me'],
    retry: false,
    queryFn: () =>
      api.get<Admin>('/platform/me').catch((error) => {
        if (error instanceof RequestError && error.status === 401) return null;
        throw error;
      }),
  });
  if (me.error)
    return (
      <Entrance title="Super Admin">
        <Notice tone="late">{me.error.message}</Notice>
      </Entrance>
    );
  if (me.data === undefined) return <p className="p-6 text-quiet">Loading</p>;
  if (!me.data) return <LogIn onDone={() => queries.invalidateQueries()} />;
  return <Restaurants admin={me.data} />;
}

function LogIn({ onDone }: { onDone: () => void }) {
  const [needsTotp, setNeedsTotp] = useState(false);
  const [setup, setSetup] = useState<{ email: string; password: string } | null>(null);
  if (setup) {
    return (
      <Entrance title="Two-step login" intro="It is required for this site.">
        <TwoStepSetup
          {...setup}
          onDone={() => {
            setSetup(null);
            setNeedsTotp(true);
          }}
        />
      </Entrance>
    );
  }
  return (
    <Entrance title="Super Admin">
      <Form
        submit="Log in"
        onSubmit={async ({ email = '', password = '', totp }) => {
          try {
            await api.post('/platform/login', { email, password, totp: totp || undefined });
            onDone();
          } catch (error) {
            if (error instanceof RequestError && error.code === 'TOTP_REQUIRED' && !needsTotp)
              return setNeedsTotp(true);
            if (error instanceof RequestError && error.code === 'TOTP_SETUP_REQUIRED')
              return setSetup({ email, password });
            throw error;
          }
        }}
      >
        <Field label="Email" name="email" type="email" autoComplete="username" autoFocus />
        <Field label="Password" name="password" type="password" autoComplete="current-password" />
        {needsTotp && (
          <Field
            label="6 digits from your authenticator app"
            name="totp"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            autoFocus
          />
        )}
      </Form>
    </Entrance>
  );
}

const STATUS: Record<string, string> = {
  trialing: 'Trial',
  active: 'Paid',
  past_due: 'Overdue',
  restricted: 'Ended',
};

function Restaurants({ admin }: { admin: Admin }) {
  const queries = useQueryClient();
  const [search, setSearch] = useState('');
  const term = useDeferredValue(search);
  const [open, setOpen] = useState<PlatformRestaurant | null>(null);
  const list = useQuery({
    queryKey: ['restaurants', term],
    queryFn: () =>
      api.get<{ restaurants: PlatformRestaurant[] }>(`/platform/restaurants?search=${encodeURIComponent(term)}`),
    placeholderData: (previous) => previous,
  });
  const restaurants = list.data?.restaurants ?? [];

  return (
    <main className="mx-auto max-w-6xl px-4 py-6">
      <header className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold">Restaurants</h1>
        <div className="flex items-center gap-4">
          <span className="text-quiet">{admin.full_name}</span>
          <Button
            look="plain"
            onClick={async () => {
              await api.post('/platform/logout').catch(() => {});
              queries.clear();
              location.reload();
            }}
          >
            Log out
          </Button>
        </div>
      </header>
      <input
        type="search"
        aria-label="Search by name"
        placeholder="Search by name"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        className="mb-4 min-h-12 w-full max-w-sm rounded-base border border-line bg-white px-3"
      />
      {list.error && <Notice tone="late">{list.error.message}</Notice>}
      {list.data && !restaurants.length && (
        <p className="text-quiet">{term ? 'Nothing matches.' : 'No restaurant has signed up yet.'}</p>
      )}
      {restaurants.length > 0 && (
        <div className="overflow-x-auto border-y border-line bg-white">
          <table className="w-full min-w-3xl text-left tabular-nums">
            <thead className="border-b border-line text-sm text-quiet">
              <tr>
                {['Name', 'Plan', 'Status', 'Ends', 'Joined', ''].map((heading) => (
                  <th key={heading} scope="col" className="px-4 py-2 font-medium">
                    {heading || <span className="sr-only">Actions</span>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {restaurants.map((r) => (
                <tr key={r.id}>
                  <th scope="row" className="px-4 py-2 font-semibold">
                    {r.name}
                  </th>
                  <td className="px-4">{r.plan_name}</td>
                  <td className="px-4">
                    <RestaurantStatus restaurant={r} />
                  </td>
                  <td className="px-4">{r.current_period_end && formatDate(r.current_period_end)}</td>
                  <td className="px-4">{formatDate(r.created_at)}</td>
                  <td className="px-4 py-2 text-right">
                    {admin.level === 'owner' && (
                      <Button look="plain" aria-label={`Manage ${r.name}`} onClick={() => setOpen(r)}>
                        Manage
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {open && (
        <Dialog title={open.name} onClose={() => setOpen(null)}>
          <Manage
            restaurant={open}
            onSaved={() => {
              setOpen(null);
              void queries.invalidateQueries({ queryKey: ['restaurants'] });
            }}
          />
        </Dialog>
      )}
    </main>
  );
}

function RestaurantStatus({ restaurant }: { restaurant: PlatformRestaurant }) {
  if (restaurant.status !== 'active') return <strong className="text-late">Suspended</strong>;
  const status = restaurant.subscription_status ?? '';
  return <span className={status === 'past_due' ? 'font-semibold text-wait' : ''}>{STATUS[status] ?? 'No plan'}</span>;
}

function Manage({ restaurant, onSaved }: { restaurant: PlatformRestaurant; onSaved: () => void }) {
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => api.get<{ plans: Plan[] }>('/platform/plans') });
  const suspended = restaurant.status === 'suspended';
  if (!plans.data) return <p className="text-quiet">Loading</p>;
  return (
    <div className="grid gap-6">
      <Form
        submit="Save plan"
        onSubmit={async (values) => {
          await api.put(`/platform/restaurants/${restaurant.id}/subscription`, {
            plan_key: values.plan_key,
            status: values.status,
            interval: values.interval || null,
            current_period_end: values.end ? `${values.end}T23:59:59+05:30` : '',
            reason: values.reason,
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
        <Field
          label="Last day"
          name="end"
          type="date"
          defaultValue={
            restaurant.current_period_end
              ? new Date(restaurant.current_period_end).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
              : ''
          }
        />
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

const element = document.getElementById('root');
if (!element) throw new Error('index.html has no #root');
createRoot(element).render(
  <StrictMode>
    <QueryClientProvider client={new QueryClient()}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
