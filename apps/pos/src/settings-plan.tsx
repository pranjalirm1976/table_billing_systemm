// What the restaurant pays for and what it gets, and how to reach support. Renewals are
// paid outside the app for now: support records them the same day.
import type { MySubscription } from '@pos/contracts';
import { api, formatDate, formatRupees, formatTime, Section } from '@pos/ui';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { SettingsTabs } from './settings-tabs.tsx';
import { Loading, PageTitle } from './shell.tsx';

const STATUS: Record<MySubscription['status'], (end: string) => string> = {
  trialing: (end) => `Free trial until ${formatDate(end)}`,
  active: (end) => `Paid until ${formatDate(end)}`,
  past_due: () => 'The payment is overdue',
  restricted: (end) => `Ended on ${formatDate(end)}. Paid features are off until you renew.`,
  cancelled: () => 'Cancelled',
};

const FEATURES: [key: string, label: string][] = [
  ['qr_ordering', 'Guests order by QR'],
  ['kitchen_display', 'Kitchen screen'],
  ['gateway_payments', 'Payment gateway'],
  ['all_reports', 'Every report (Sales and GST are in every plan)'],
];

export function PlanSettings() {
  const query = useQuery({ queryKey: ['subscription'], queryFn: () => api.get<MySubscription>('/subscription') });
  const plan = query.data;
  return (
    <>
      <PageTitle title="Settings" />
      <SettingsTabs />
      {!plan ? (
        <Loading query={query} />
      ) : (
        <>
          <Section title="Your plan" intro="Billing, your reports and your data stay available whatever happens.">
            <p>
              <strong className="text-lg">{plan.plan_name}</strong>
              {plan.interval && (
                <span className="text-quiet">, paid {plan.interval === 'year' ? 'yearly' : 'monthly'}</span>
              )}
              <span className="block">{STATUS[plan.status](plan.current_period_end)}</span>
            </p>
            <ul className="divide-y divide-line border-y border-line bg-white">
              <li className="flex justify-between gap-4 px-4 py-2">
                <span>Devices</span>
                <span>Up to {Number(plan.entitlements.max_devices ?? 0)}</span>
              </li>
              {FEATURES.map(([key, label]) => (
                <li key={key} className="flex justify-between gap-4 px-4 py-2">
                  <span>{label}</span>
                  <span className={plan.entitlements[key] ? '' : 'text-quiet'}>
                    {plan.entitlements[key] ? 'Included' : 'Not included'}
                  </span>
                </li>
              ))}
            </ul>
            <p>
              To renew or change the plan, pay by UPI or bank transfer and send us the reference under{' '}
              <Link to="/help" className="font-medium underline">
                Help
              </Link>
              . We update it the same day.
            </p>
          </Section>
          <Section title="Payments" intro="What you paid us, and for which period.">
            {plan.payments.length ? (
              <ul className="divide-y divide-line border-y border-line bg-white">
                {plan.payments.map((p) => (
                  <li key={p.id} className="flex flex-wrap justify-between gap-x-4 px-4 py-2">
                    <span>
                      {formatDate(p.period_start)} to {formatDate(p.period_end)}
                      <span className="block text-sm text-quiet">
                        Paid {formatDate(p.created_at)}
                        {p.method && `, ${p.method.replace('_', ' ')}`}
                        {p.reference && `, ${p.reference}`}
                      </span>
                    </span>
                    <span className="font-semibold tabular-nums">{formatRupees(p.amount_paise + p.tax_paise)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-quiet">No payments yet.</p>
            )}
          </Section>
          {plan.reminders.length > 0 && (
            <Section title="Reminders" intro="Sent to the owners' email before the plan ends.">
              <ul className="divide-y divide-line border-y border-line bg-white">
                {plan.reminders.map((m) => (
                  <li key={m.id} className="px-4 py-2">
                    {m.subject}
                    <span className="block text-sm text-quiet">
                      {m.sent_at ? `Sent ${formatTime(m.sent_at)}` : m.error ? 'Could not be sent' : 'Not sent yet'}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </>
      )}
    </>
  );
}
