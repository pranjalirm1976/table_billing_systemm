// The cash drawer of this till: open with a counted float, note cash taken out or put in,
// and close with a count. The count is blind: the expected amount shows only after it.
import type { CashShift } from '@pos/contracts';
import { parseRupees } from '@pos/domain';
import { api, Button, Field, Form, formatClock, formatDate, formatRupees, Notice, Section } from '@pos/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useBranchId, useRefresh, useShift } from './data.ts';
import { useCan, useMe } from './session.ts';

const rupees = (text: string | undefined) => parseRupees(text ?? '');

export function ShiftPage() {
  const me = useMe();
  const can = useCan();
  const shift = useShift(Boolean(me.device));
  const [closed, setClosed] = useState<CashShift | null>(null);
  return (
    <div className="mx-auto grid max-w-xl gap-8">
      <h1 className="text-2xl font-semibold">Cash drawer</h1>
      {closed && <ClosedSummary shift={closed} onDone={() => setClosed(null)} />}
      {!me.device ? (
        <Notice tone="wait">A drawer belongs to a till. Open this page on the till next to the drawer.</Notice>
      ) : shift.data === undefined ? null : shift.data === null ? (
        !closed && can('shifts.operate') && <OpenShift />
      ) : (
        <OpenDrawer shift={shift.data} canOperate={can('shifts.operate')} onClosed={setClosed} />
      )}
      {can('reports.view') && <PastShifts />}
    </div>
  );
}

function OpenShift() {
  const refresh = useRefresh('shift');
  return (
    <Section title="Start the day">
      <Form
        submit="Open the drawer"
        onSubmit={async ({ float }) => {
          await api.post('/shifts', { opening_float_paise: rupees(float) ?? 0 });
          await refresh();
        }}
      >
        <p className="text-quiet">Count the cash in the drawer, coins included, and enter it here.</p>
        <Field label="Cash in the drawer now (₹)" name="float" inputMode="decimal" defaultValue="0" autoFocus />
      </Form>
    </Section>
  );
}

function OpenDrawer({
  shift,
  canOperate,
  onClosed,
}: {
  shift: CashShift;
  canOperate: boolean;
  onClosed: (shift: CashShift) => void;
}) {
  const refresh = useRefresh('shift', 'shifts');
  const [direction, setDirection] = useState<'out' | 'in'>('out');
  return (
    <>
      <Section title={`Open since ${formatClock(shift.opened_at)}`}>
        <p className="text-quiet">
          Opened by {shift.opened_by} with {formatRupees(shift.opening_float_paise)} in the drawer.
        </p>
      </Section>
      {canOperate && (
        <Section title="Cash taken out or put in">
          <div className="flex gap-2">
            {(['out', 'in'] as const).map((d) => (
              <Button key={d} look={direction === d ? 'primary' : 'plain'} onClick={() => setDirection(d)}>
                {d === 'out' ? 'Taken out' : 'Put in'}
              </Button>
            ))}
          </div>
          <Form
            submit={direction === 'out' ? 'Note cash taken out' : 'Note cash put in'}
            onSubmit={async ({ amount, reason }) => {
              const value = rupees(amount) ?? 0;
              await api.post(`/shifts/${shift.id}/movements`, {
                amount_paise: direction === 'out' ? -value : value,
                reason,
              });
              await refresh();
            }}
          >
            <Field label="Amount (₹)" name="amount" inputMode="decimal" />
            <Field
              label="What for?"
              name="reason"
              maxLength={120}
              autoComplete="off"
              placeholder={direction === 'out' ? 'Vegetables, gas cylinder' : 'Change from the bank'}
            />
          </Form>
        </Section>
      )}
      {canOperate && (
        <Section title="Close the drawer">
          <Form
            submit="Close the drawer"
            onSubmit={async ({ counted, note }) => {
              const answer = await api.post<{ shift: CashShift }>(`/shifts/${shift.id}/close`, {
                counted_cash_paise: rupees(counted) ?? 0,
                note: note?.trim() || null,
              });
              onClosed(answer.shift);
              await refresh();
            }}
          >
            <p className="text-quiet">Count everything in the drawer before you look at what the till expects.</p>
            <Field label="Cash counted (₹)" name="counted" inputMode="decimal" />
            <Field label="Note, if any" name="note" maxLength={300} autoComplete="off" />
          </Form>
        </Section>
      )}
    </>
  );
}

function difference(shift: CashShift) {
  return (shift.counted_cash_paise ?? 0) - shift.expected_cash_paise;
}

function ClosedSummary({ shift, onDone }: { shift: CashShift; onDone: () => void }) {
  const diff = difference(shift);
  const row = (label: string, paise: number) => (
    <p className="flex justify-between gap-3">
      <span>{label}</span>
      <span className="tabular-nums">{formatRupees(paise)}</span>
    </p>
  );
  return (
    <section aria-label="Drawer closed" className="grid gap-2 rounded-base border border-line bg-white p-4">
      <p className={`text-2xl font-semibold ${diff === 0 ? 'text-brand' : 'text-late'}`} role="status">
        {diff === 0
          ? 'The drawer matches'
          : diff > 0
            ? `${formatRupees(diff)} more than expected`
            : `${formatRupees(-diff)} short`}
      </p>
      {row('Opening cash', shift.opening_float_paise)}
      {row('Cash sales', shift.cash_sales_paise)}
      {shift.cash_tips_paise > 0 && row('Cash tips', shift.cash_tips_paise)}
      {shift.movements_paise !== 0 && row('Taken out or put in', shift.movements_paise)}
      {row('Expected', shift.expected_cash_paise)}
      {row('Counted', shift.counted_cash_paise ?? 0)}
      <Button look="plain" className="justify-self-start" onClick={onDone}>
        Done
      </Button>
    </section>
  );
}

function PastShifts() {
  const branchId = useBranchId();
  const { data } = useQuery({
    queryKey: ['shifts', branchId],
    queryFn: async () => (await api.get<{ shifts: CashShift[] }>(`/branches/${branchId}/shifts`)).shifts,
  });
  const closed = (data ?? []).filter((s) => s.closed_at);
  if (!closed.length) return null;
  return (
    <Section title="Earlier shifts">
      <ul className="grid gap-2">
        {closed.slice(0, 30).map((s) => {
          const diff = difference(s);
          return (
            <li key={s.id} className="flex justify-between gap-3 border-b border-line pb-2">
              <span>
                {formatDate(s.opened_at)}, {s.device}
                <span className="block text-sm text-quiet">
                  {s.opened_by}
                  {s.closed_by && s.closed_by !== s.opened_by && ` to ${s.closed_by}`}
                  {s.closing_note && `, “${s.closing_note}”`}
                </span>
              </span>
              <span className={`tabular-nums ${diff === 0 ? '' : 'text-late'}`}>
                {diff === 0 ? 'Matched' : `${diff > 0 ? '+' : '−'}${formatRupees(Math.abs(diff))}`}
              </span>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
