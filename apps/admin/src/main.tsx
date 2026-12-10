import '@pos/ui/styles.css';
import { api, Button, Entrance, Field, Form, Notice, RequestError, TwoStepSetup } from '@pos/ui';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Analytics, Audit, Plans } from './business.tsx';
import type { Admin } from './parts.tsx';
import { Profile, Restaurants } from './restaurants.tsx';
import { Tickets, Today } from './work.tsx';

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
  return <Shell admin={me.data} />;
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

const PAGES = {
  today: 'Today',
  restaurants: 'Restaurants',
  support: 'Support',
  plans: 'Plans',
  analytics: 'Analytics',
  audit: 'Audit',
} as const;
type Page = keyof typeof PAGES;

/** The page and the open restaurant live in the address, so Back and a shared link work. */
function useAddress() {
  const read = () => {
    const [page, id] = location.hash.slice(1).split('/');
    return { page: (page && page in PAGES ? page : 'today') as Page, id: id || null };
  };
  const [address, setAddress] = useState(read);
  useEffect(() => {
    const changed = () => setAddress(read());
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  });
  const go = (page: Page, id?: string) => {
    location.hash = id ? `${page}/${id}` : page;
  };
  return { ...address, go };
}

function Shell({ admin }: { admin: Admin }) {
  const queries = useQueryClient();
  const { page, id, go } = useAddress();
  const open = (restaurantId: string) => go('restaurants', restaurantId);
  return (
    <div className="min-h-dvh">
      <header className="border-b border-line bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4">
          <p className="py-3 font-semibold">Super Admin</p>
          <nav aria-label="Pages" className="flex flex-wrap">
            {(Object.entries(PAGES) as [Page, string][]).map(([key, label]) => (
              <a
                key={key}
                href={`#${key}`}
                aria-current={key === page ? 'page' : undefined}
                className="flex min-h-12 items-center border-b-2 border-transparent px-3 font-medium text-quiet hover:text-ink aria-[current=page]:border-brand aria-[current=page]:text-ink"
              >
                {label}
              </a>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-4">
            <span className="text-quiet">
              {admin.full_name}
              {admin.level !== 'owner' && ', support'}
            </span>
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
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-6">
        {!(page === 'restaurants' && id) && <h1 className="mb-6 text-2xl font-semibold">{PAGES[page]}</h1>}
        {page === 'today' && <Today onOpen={open} />}
        {page === 'restaurants' &&
          (id ? <Profile id={id} admin={admin} onBack={() => go('restaurants')} /> : <Restaurants onOpen={open} />)}
        {page === 'support' && <Tickets />}
        {page === 'plans' && <Plans admin={admin} />}
        {page === 'analytics' && <Analytics />}
        {page === 'audit' && <Audit />}
      </main>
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
