import { Link } from '@tanstack/react-router';
import { useCan } from './session.ts';

export function SettingsTabs() {
  const can = useCan();
  const tabs = [
    { to: '/settings', label: 'General', show: true },
    { to: '/settings/tables', label: 'Tables', show: can('tables.manage') },
    { to: '/settings/qr', label: 'QR ordering', show: can('tables.manage') },
    { to: '/settings/taxes', label: 'Taxes', show: can('settings.manage') },
    { to: '/settings/kitchen', label: 'Kitchen', show: can('settings.manage') },
    { to: '/settings/printers', label: 'Printers', show: can('settings.manage') },
    { to: '/settings/payments', label: 'Payments', show: can('settings.manage') },
    { to: '/settings/plan', label: 'Plan', show: can('subscription.manage') },
    { to: '/settings/help', label: 'Help', show: can('reports.view') },
  ].filter((t) => t.show);
  if (tabs.length < 2) return null;
  return (
    <nav aria-label="Settings" className="-mt-2 mb-4 flex gap-5 overflow-x-auto">
      {tabs.map((tab) => (
        <Link
          key={tab.to}
          to={tab.to}
          activeOptions={{ exact: true }}
          className="flex min-h-12 items-center border-b-2 border-transparent font-medium text-quiet hover:text-ink"
          activeProps={{ className: '!border-brand !text-ink' }}
        >
          {tab.label}
        </Link>
      ))}
    </nav>
  );
}
