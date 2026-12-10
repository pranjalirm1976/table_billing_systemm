// Help for everyone who works here: short guides for the common moments of an evening,
// and, for owners and managers, a line to support.
import type { SupportAccess, SupportMessage, SupportTicket } from '@pos/contracts';
import { api, Button, Dialog, Field, Form, formatTime, Notice, Section, Select, TextArea } from '@pos/ui';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useRefresh } from './data.ts';
import { useCan } from './session.ts';
import { Loading, PageTitle } from './shell.tsx';

type Guide = { title: string; for: 'everyone' | 'owner'; steps: string[]; note?: string };

const GUIDES: Guide[] = [
  {
    title: 'Starting the day',
    for: 'everyone',
    steps: [
      'Turn on the till and the printers, and open this app.',
      'Sign in with your PIN. Each person uses their own, so the history shows who did what.',
      'On the kitchen screen, tap once: browsers keep sound off until someone taps.',
      'Whoever handles cash opens the drawer under Cash and counts the float.',
    ],
  },
  {
    title: 'Taking an order',
    for: 'everyone',
    steps: [
      'On the floor, tap a free table and enter how many guests.',
      'Add dishes. Search by name or short code; choices like size or spice open by themselves.',
      'Send. The kitchen sees it at once and the slip prints at its station.',
      'To add more later, open the table again and add dishes. They go as a new round.',
    ],
  },
  {
    title: 'Orders from guests’ phones',
    for: 'everyone',
    steps: [
      'A guest scans the code on the table and orders. You hear a sound and see it under Orders.',
      'Look at it, then approve or reject. Only approved orders reach the kitchen.',
      'Unsure about an order? Walk to the table first: a rejected guest sees "Please order with our staff".',
    ],
    note: 'Nobody answers for 3 minutes? The guest is asked to call staff, so no order waits unseen.',
  },
  {
    title: 'Taking back a dish',
    for: 'everyone',
    steps: [
      'Open the table, tap the dish and choose Cancel, with the reason.',
      'Once cooking has started, a manager confirms with their PIN.',
      'After the bill is printed, the dish comes back as a credit note instead, from the bill.',
    ],
  },
  {
    title: 'Billing and payment',
    for: 'everyone',
    steps: [
      'Open the table and tap Bill. Check the dishes and any discount, then issue it.',
      'For UPI, show the QR on the till: it already carries the amount. Confirm when the money arrives.',
      'For cash, enter what the guest gave; the change is worked out.',
      'Split a bill by paying part cash and part UPI. The table closes when nothing is owed.',
    ],
    note: 'A wrong bill is not edited. Void it with a reason, or give dishes back with a credit note. Both stay in the reports.',
  },
  {
    title: 'When the internet drops',
    for: 'everyone',
    steps: [
      'Keep working. Orders taken on the till and waiter phones are kept and sent when the line returns.',
      'The top of the screen says how many are waiting to go. Do not close the app meanwhile.',
      'Switch the till to the backup hotspot if it lasts more than a few minutes.',
    ],
    note: 'Bills need the connection, so the number on each bill stays in order.',
  },
  {
    title: 'A printer that does not print',
    for: 'everyone',
    steps: [
      'The kitchen screen and the floor show a red notice for a slip that failed.',
      'Check paper, power and cable, and that the print agent computer is on.',
      'Tap Print again on the ticket. Nothing is lost: the kitchen screen has every order.',
    ],
  },
  {
    title: 'Closing the day',
    for: 'everyone',
    steps: [
      'Bill and close every table. The floor shows any still open.',
      'Under Cash, count the drawer and close it. A difference needs a reason.',
      'The owner sees the day under Today and Reports; the business day runs until 4 am.',
    ],
  },
  {
    title: 'Reports and GST',
    for: 'owner',
    steps: [
      'Reports cover any range of business days, and each downloads as a spreadsheet.',
      'The GST report goes by the date on each bill, as the return needs. Give it to your accountant each month.',
      'The leakage report shows voids, tables that left unpaid and dishes taken back after cooking.',
    ],
  },
  {
    title: 'Your data',
    for: 'owner',
    steps: [
      'Settings, General, "Download all your data" gives every record as spreadsheets in one file.',
      'It is yours whatever happens to your plan: billing, reports and data stay after a plan ends.',
    ],
  },
];

export function HelpPage() {
  const can = useCan();
  const owner = can('settings.manage');
  const guides = GUIDES.filter((g) => g.for === 'everyone' || owner);
  return (
    <>
      <PageTitle title="Help" />
      {owner && (
        <p className="mb-6 max-w-2xl">
          Setting up?{' '}
          <Link to="/setup" className="font-semibold text-brand underline underline-offset-4">
            See the first-day checklist
          </Link>
          .
        </p>
      )}
      <div className="grid max-w-3xl gap-3">
        {guides.map((g) => (
          <details key={g.title} className="group rounded-base border border-line bg-white open:shadow-sm">
            <summary className="flex min-h-12 cursor-pointer items-center justify-between gap-4 px-4 py-3 font-semibold">
              {g.title}
              <span aria-hidden="true" className="text-quiet transition-transform group-open:rotate-90">
                ›
              </span>
            </summary>
            <div className="grid gap-3 px-4 pb-4">
              <ol className="grid list-decimal gap-2 pl-5">
                {g.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
              {g.note && <p className="text-quiet">{g.note}</p>}
            </div>
          </details>
        ))}
      </div>
      <div className="mt-8">
        {can('reports.view') ? (
          <Tickets />
        ) : (
          <p className="text-quiet">Something not working? Tell the owner or manager: they can ask support here.</p>
        )}
        {owner && <SupportAccessSection />}
      </div>
    </>
  );
}

const TICKET_STATUS: Record<SupportTicket['status'], string> = {
  open: 'Waiting for support',
  waiting: 'Support answered',
  resolved: 'Solved',
};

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
