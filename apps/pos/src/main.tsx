import '@pos/ui/styles.css';
import type { DeviceHome, Me } from '@pos/contracts';
import { api, RequestError } from '@pos/ui';
import { QueryCache, QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  type RouteComponent,
  RouterProvider,
} from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BillsPage } from './bills.tsx';
import { DashboardPage } from './dashboard.tsx';
import { PinScreen, SignedOut } from './entrance.tsx';
import { HistoryPage, HomePage } from './home.tsx';
import { KitchenPage } from './kitchen.tsx';
import { MenuPage } from './menu.tsx';
import { keepScreens, restoreScreens, startOffline } from './offline.ts';
import { OrdersPage } from './orders.tsx';
import { PrinterSettings } from './printers.tsx';
import { ReportsPage } from './reports.tsx';
import { finishLeaving, MeContext } from './session.ts';
import { SettingsPage } from './settings.tsx';
import { KitchenSettings } from './settings-kitchen.tsx';
import { PaymentSettings } from './settings-payments.tsx';
import { HelpSettings, PlanSettings } from './settings-plan.tsx';
import { QrSettings } from './settings-qr.tsx';
import { TableSettings } from './settings-tables.tsx';
import { TaxSettings } from './settings-tax.tsx';
import { Loading, Shell } from './shell.tsx';
import { ShiftPage } from './shift.tsx';
import { SoldOutPage } from './sold-out.tsx';
import { StaffPage } from './staff.tsx';
import { TablePage } from './table.tsx';

const isSignedOut = (error: unknown) => error instanceof RequestError && error.status === 401;

const client: QueryClient = new QueryClient({
  queryCache: new QueryCache({
    // The session ended (disabled, device removed, expired): go back to the entrance.
    onError: (error, query) => {
      if (isSignedOut(error) && !['me', 'device'].includes(String(query.queryKey[0]))) {
        void client.invalidateQueries({ queryKey: ['me'] });
      }
    },
  }),
  defaultOptions: {
    queries: { staleTime: 60_000, retry: (count, error) => !(error instanceof RequestError) && count < 2 },
  },
});

const root = createRootRoute({ component: Shell });
const page = (path: string, component: RouteComponent) => createRoute({ getParentRoute: () => root, path, component });
const router = createRouter({
  routeTree: root.addChildren([
    page('/', HomePage),
    page('/tables/$id', TablePage),
    page('/orders', OrdersPage),
    page('/kitchen', KitchenPage),
    page('/menu', MenuPage),
    // Reading spreadsheets needs a lot of code that nobody else has to download.
    page(
      '/menu/import',
      lazyRouteComponent(() => import('./menu-import.tsx'), 'ImportPage'),
    ),
    page('/sold-out', SoldOutPage),
    page('/settings/tables', TableSettings),
    page('/settings/qr', QrSettings),
    page('/settings/taxes', TaxSettings),
    page('/settings/kitchen', KitchenSettings),
    page('/settings/printers', PrinterSettings),
    page('/settings/payments', PaymentSettings),
    page('/settings/plan', PlanSettings),
    page('/settings/help', HelpSettings),
    page('/staff', StaffPage),
    page('/history', HistoryPage),
    page('/dashboard', DashboardPage),
    page('/reports', ReportsPage),
    page('/shift', ShiftPage),
    page('/bills', BillsPage),
    page('/settings', SettingsPage),
  ]),
  defaultNotFoundComponent: () => <p>This page does not exist.</p>,
});

/** Null means "nobody is signed in", which is an answer and not a failure. */
const orNull = async <T,>(request: Promise<T>): Promise<T | null> => {
  try {
    return await request;
  } catch (error) {
    if (isSignedOut(error)) return null;
    throw error;
  }
};

function App() {
  const queries = useQueryClient();
  const me = useQuery({ queryKey: ['me'], queryFn: () => finishLeaving().then(() => orNull(api.get<Me>('/auth/me'))) });
  const device = useQuery({
    queryKey: ['device'],
    queryFn: () => orNull(api.get<DeviceHome>('/device')),
    enabled: me.data === null,
    staleTime: 0,
  });

  if (me.data) {
    return (
      <MeContext value={me.data}>
        <RouterProvider router={router} />
      </MeContext>
    );
  }
  const waiting = me.data === undefined ? me : device;
  if (waiting.data === undefined) {
    return (
      <main className="p-6">
        <Loading query={waiting} />
      </main>
    );
  }
  const signedIn = async () => {
    await router.navigate({ to: '/' });
    await queries.resetQueries({ queryKey: ['me'] });
  };
  return device.data ? (
    <PinScreen home={device.data} onSignedIn={signedIn} />
  ) : (
    <SignedOut onSignedIn={signedIn} onConnected={() => queries.invalidateQueries({ queryKey: ['device'] })} />
  );
}

const element = document.getElementById('root');
if (!element) throw new Error('index.html has no #root');
startOffline();
// The last screens first, so a till that starts without a connection can still take orders.
void restoreScreens(client).finally(() => {
  keepScreens(client);
  createRoot(element).render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>
    </StrictMode>,
  );
});
