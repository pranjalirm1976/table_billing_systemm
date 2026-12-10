// What the restaurant pays for and what it gets, and how to reach support. Renewals are
// paid outside the app for now: support records them the same day.
import type { MySubscription, SupportAccess, SupportMessage, SupportTicket } from '@pos/contracts';
import {
  api,
  Button,
  Dialog,
  Field,
  Form,
  formatDate,
  formatRupees,
  formatTime,
  Notice,
  Section,
  Select,
  TextArea,
} from '@pos/ui';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useRefresh } from './data.ts';
import { useCan } from './session.ts';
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
              <Link to="/settings/help" className="font-medium underline">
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

const TICKET_STATUS: Record<SupportTicket['status'], string> = {
  open: 'Waiting for support',
  waiting: 'Support answered',
  resolved: 'Solved',
};

export function HelpSettings() {
  const can = useCan();
  return (
    <>
      <PageTitle title="Settings" />
      <SettingsTabs />
      <Tickets />
      {can('settings.manage') && <SupportAccessSection />}
    </>
  );
}

function Tickets() {
  const query = useQuery({
    queryKey: ['support-tickets'],
    queryFn: () => api.get<{ tickets: SupportTicket[] }>('/support/tickets'),
    refetchInterval: 60_000,
  });
  const refresh = useRefresh('support-tickets');
  const [asking, setAsking] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Section
      title="Ask support"
      intro="We answer within a working day, and within the hour for anything that stops service."
    >
      {query.data ? (
        <>
          {query.data.tickets.length > 0 && (
            <ul className="divide-y divide-line border-y border-line bg-white">
              {query.data.tickets.map((t) => (
                <li key={t.id}>
                  <button
                    type="button"
                    onClick={() => setOpen(t.id)}
                    className="flex min-h-12 w-full flex-wrap items-center justify-between gap-x-4 px-4 py-2 text-left hover:bg-brand-soft"
                  >
                    <span>
                      <span className="font-semibold">{t.subject}</span>
                      <span className="block text-sm text-quiet">
                        {t.opened_by}, {formatTime(t.created_at)}
                      </span>
                    </span>
                    <span className={t.status === 'waiting' ? 'font-semibold text-brand' : 'text-quiet'}>
                      {TICKET_STATUS[t.status]}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {asking ? (
            <Form
              submit="Send question"
              secondary={
                <Button look="plain" onClick={() => setAsking(false)}>
                  Cancel
                </Button>
              }
              onSubmit={async (values) => {
                const { ticket } = await api.post<{ ticket: SupportTicket }>('/support/tickets', values);
                await refresh();
                setAsking(false);
                setOpen(ticket.id);
              }}
            >
              <Field label="Subject" name="subject" maxLength={120} autoFocus />
              <TextArea label="What happened" name="body" maxLength={5000} />
              <Select label="How urgent" name="priority" defaultValue="normal">
                <option value="normal">It can wait for a working day</option>
                <option value="urgent">It stops service</option>
              </Select>
            </Form>
          ) : (
            <Button className="justify-self-start" onClick={() => setAsking(true)}>
              Ask a question
            </Button>
          )}
        </>
      ) : (
        <Loading query={query} />
      )}
      {open && <Thread id={open} onClose={() => setOpen(null)} />}
    </Section>
  );
}

function Thread({ id, onClose }: { id: string; onClose: () => void }) {
  const query = useQuery({
    queryKey: ['support-tickets', id],
    queryFn: () => api.get<{ ticket: SupportTicket; messages: SupportMessage[] }>(`/support/tickets/${id}`),
    refetchInterval: 30_000,
  });
  const refresh = useRefresh('support-tickets');
  const ticket = query.data?.ticket;
  return (
    <Dialog title={ticket?.subject ?? 'Question'} onClose={onClose}>
      {query.data && ticket ? (
        <div className="grid gap-4">
          <ol className="grid max-h-[50vh] gap-3 overflow-y-auto">
            {query.data.messages.map((m) => (
              <li
                key={m.id}
                className={`grid gap-1 rounded-base p-3 ${m.from_platform ? 'bg-brand-soft' : 'border border-line bg-white'}`}
              >
                <span className="text-sm text-quiet">
                  {m.author_name}, {formatTime(m.created_at)}
                </span>
                <span className="whitespace-pre-wrap">{m.body}</span>
              </li>
            ))}
          </ol>
          <Form
            key={query.data.messages.length}
            submit="Send"
            secondary={
              ticket.status !== 'resolved' && (
                <Button
                  look="plain"
                  onClick={async () => {
                    await api.put(`/support/tickets/${id}/status`, { status: 'resolved' });
                    await refresh();
                    onClose();
                  }}
                >
                  Mark as solved
                </Button>
              )
            }
            onSubmit={async (values) => {
              await api.post(`/support/tickets/${id}/messages`, values);
              await refresh();
            }}
          >
            <TextArea label={ticket.status === 'resolved' ? 'Reopen with a message' : 'Reply'} name="body" />
          </Form>
        </div>
      ) : (
        <Loading query={query} />
      )}
    </Dialog>
  );
}

function SupportAccessSection() {
  const query = useQuery({
    queryKey: ['support-access'],
    queryFn: () => api.get<{ access: (SupportAccess & { active: boolean })[] }>('/support/access'),
  });
  const refresh = useRefresh('support-access');
  const current = query.data?.access.find((g) => g.active);
  return (
    <Section
      title="Let support look"
      intro="Support sees your recent history and devices, never more than you allow and never for longer. Each look is in your history."
    >
      {!query.data ? (
        <Loading query={query} />
      ) : current ? (
        <div className="grid gap-3">
          <Notice tone="wait">
            Support can look until {formatTime(current.expires_at)}, for “{current.reason}”.
          </Notice>
          <Button
            look="plain"
            className="justify-self-start"
            onClick={async () => {
              await api.delete(`/support/access/${current.id}`);
              await refresh();
            }}
          >
            End it now
          </Button>
        </div>
      ) : (
        <Form
          submit="Let support look"
          onSubmit={async ({ reason = '', hours = '2' }) => {
            await api.post('/support/access', { reason, hours: Number(hours) });
            await refresh();
          }}
        >
          <Field label="Why" name="reason" placeholder="The printer question" maxLength={300} />
          <Select label="For" name="hours" defaultValue="2">
            <option value="1">1 hour</option>
            <option value="2">2 hours</option>
            <option value="8">8 hours</option>
            <option value="24">24 hours</option>
          </Select>
        </Form>
      )}
    </Section>
  );
}
