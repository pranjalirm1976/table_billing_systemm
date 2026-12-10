// Today's calls to make, and the support inbox.
import type { PlatformRestaurant, PlatformToday, SupportMessage, SupportTicket } from '@pos/contracts';
import { api, Button, Dialog, Form, formatDate, formatTime, Notice, TextArea } from '@pos/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Block, daysUntil, Failed, Rows } from './parts.tsx';

export function Today({ onOpen }: { onOpen: (id: string) => void }) {
  const query = useQuery({
    queryKey: ['today'],
    queryFn: () => api.get<PlatformToday>('/platform/today'),
    refetchInterval: 120_000,
  });
  const [ticket, setTicket] = useState<string | null>(null);
  const today = query.data;
  if (!today) return <Failed error={query.error} />;
  const restaurant = (r: PlatformRestaurant, note: string) => (
    <li key={r.id}>
      <button
        type="button"
        onClick={() => onOpen(r.id)}
        className="flex min-h-12 w-full flex-wrap items-center justify-between gap-x-4 px-4 py-2 text-left hover:bg-brand-soft"
      >
        <span className="font-semibold">{r.name}</span>
        <span className="text-quiet">{note}</span>
      </button>
    </li>
  );
  // A busy week must not push the rest off the page.
  const few = (list: PlatformRestaurant[], note: (r: PlatformRestaurant) => string) => [
    ...list.slice(0, 8).map((r) => restaurant(r, note(r))),
    ...(list.length > 8
      ? [
          <li key="more" className="px-4 py-2 text-quiet">
            And {list.length - 8} more{list.length >= 100 ? ' or so' : ''}. Find them under Restaurants.
          </li>,
        ]
      : []),
  ];
  const ends = (r: PlatformRestaurant) => {
    const days = r.current_period_end ? daysUntil(r.current_period_end) : 0;
    const what = r.subscription_status === 'trialing' ? 'Trial' : 'Plan';
    return `${what} ends ${days <= 1 ? 'within a day' : `in ${days} days`}`;
  };
  return (
    <div className="grid gap-8 lg:grid-cols-2">
      <Block title="Questions waiting">
        <Rows empty="No open questions.">
          {today.tickets.map((t) => (
            <li key={t.id}>
              <button
                type="button"
                onClick={() => setTicket(t.id)}
                className="flex min-h-12 w-full flex-wrap items-center justify-between gap-x-4 px-4 py-2 text-left hover:bg-brand-soft"
              >
                <span>
                  <span className="font-semibold">{t.subject}</span>
                  <span className="block text-sm text-quiet">
                    {t.restaurant_name}, {formatTime(t.updated_at)}
                  </span>
                </span>
                {t.priority === 'urgent' && <strong className="text-late">Stops service</strong>}
              </button>
            </li>
          ))}
        </Rows>
      </Block>
      <Block title="Plans ending this week">
        <Rows empty="None this week.">{few(today.ending, ends)}</Rows>
      </Block>
      <Block title="Overdue">
        <Rows empty="Nobody is overdue.">
          {few(today.past_due, (r) => `Since ${formatDate(r.current_period_end ?? r.created_at)}`)}
        </Rows>
      </Block>
      <Block title="Stuck in setup">
        <Rows empty="Everyone who joined a week ago has billed.">
          {few(today.stuck, (r) => `Next: ${(r as PlatformToday['stuck'][number]).step.toLowerCase()}`)}
        </Rows>
      </Block>
      <Block title="Joined this week">
        <Rows empty="Nobody new this week.">
          {few(today.new_restaurants, (r) => `Joined ${formatDate(r.created_at)}`)}
        </Rows>
      </Block>
      <Block title="Plan ended">
        <Rows empty="No restaurant has an ended plan.">
          {few(today.restricted, (r) => `Ended ${formatDate(r.current_period_end ?? r.created_at)}`)}
        </Rows>
      </Block>
      {today.unsent_reminders.length > 0 && (
        <Block title="Reminders not sent">
          <Notice tone="wait">
            These renewal emails have not left yet. Without a mail service, call or message the owner instead.
          </Notice>
          <Rows empty="">
            {today.unsent_reminders.map((m) => (
              <li key={m.id} className="px-4 py-2">
                {m.subject}
                <span className="block text-sm text-quiet">{m.error ?? `Queued ${formatTime(m.created_at)}`}</span>
              </li>
            ))}
          </Rows>
        </Block>
      )}
      {ticket && <Thread id={ticket} onClose={() => setTicket(null)} />}
    </div>
  );
}

const TICKET_STATUS: Record<SupportTicket['status'], string> = {
  open: 'Needs an answer',
  waiting: 'Waiting on the restaurant',
  resolved: 'Solved',
};

export function Tickets() {
  const [status, setStatus] = useState<SupportTicket['status']>('open');
  const [open, setOpen] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['tickets', status],
    queryFn: () => api.get<{ tickets: SupportTicket[] }>(`/platform/tickets?status=${status}`),
    refetchInterval: 60_000,
  });
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap gap-1">
        {(Object.keys(TICKET_STATUS) as SupportTicket['status'][]).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={s === status}
            onClick={() => setStatus(s)}
            className="min-h-12 rounded-base px-4 font-medium text-quiet hover:bg-brand-soft aria-pressed:bg-ink aria-pressed:text-white"
          >
            {TICKET_STATUS[s]}
          </button>
        ))}
      </div>
      {query.data ? (
        <TicketList tickets={query.data.tickets} onOpen={setOpen} empty="Nothing here." />
      ) : (
        <Failed error={query.error} />
      )}
      {open && <Thread id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

export function TicketList({
  tickets,
  onOpen,
  empty,
}: {
  tickets: SupportTicket[];
  onOpen: (id: string) => void;
  empty: string;
}) {
  return (
    <Rows empty={empty}>
      {tickets.map((t) => (
        <li key={t.id}>
          <button
            type="button"
            onClick={() => onOpen(t.id)}
            className="flex min-h-12 w-full flex-wrap items-center justify-between gap-x-4 px-4 py-2 text-left hover:bg-brand-soft"
          >
            <span>
              <span className="font-semibold">{t.subject}</span>
              <span className="block text-sm text-quiet">
                {t.restaurant_name}, {t.opened_by}, {formatTime(t.created_at)}, {t.messages_count}{' '}
                {t.messages_count === 1 ? 'message' : 'messages'}
              </span>
            </span>
            <span className="text-quiet">
              {t.priority === 'urgent' && t.status !== 'resolved' ? (
                <strong className="text-late">Stops service</strong>
              ) : (
                TICKET_STATUS[t.status]
              )}
            </span>
          </button>
        </li>
      ))}
    </Rows>
  );
}

export function Thread({ id, onClose }: { id: string; onClose: () => void }) {
  const queries = useQueryClient();
  const query = useQuery({
    queryKey: ['ticket', id],
    queryFn: () => api.get<{ ticket: SupportTicket; messages: SupportMessage[] }>(`/platform/tickets/${id}`),
  });
  const refresh = () =>
    Promise.all(['ticket', 'tickets', 'today', 'profile'].map((key) => queries.invalidateQueries({ queryKey: [key] })));
  const ticket = query.data?.ticket;
  return (
    <Dialog title={ticket?.subject ?? 'Question'} onClose={onClose}>
      {query.data && ticket ? (
        <div className="grid gap-4">
          <p className="text-quiet">
            {ticket.restaurant_name}, {TICKET_STATUS[ticket.status].toLowerCase()}
          </p>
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
            submit="Send answer"
            secondary={
              ticket.status !== 'resolved' && (
                <Button
                  look="plain"
                  onClick={async () => {
                    await api.put(`/platform/tickets/${id}/status`, { status: 'resolved' });
                    await refresh();
                    onClose();
                  }}
                >
                  Mark as solved
                </Button>
              )
            }
            onSubmit={async (values) => {
              await api.post(`/platform/tickets/${id}/messages`, values);
              await refresh();
            }}
          >
            <TextArea label="Answer" name="body" hint="The restaurant sees your first name." />
          </Form>
        </div>
      ) : (
        <Failed error={query.error} />
      )}
    </Dialog>
  );
}
