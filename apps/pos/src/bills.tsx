// Every bill of a day, or one by its number: print it again, or give dishes and money back.
// A paid bill is never changed. A credit note gives dishes back with their tax, under its own
// number, and the money goes back from one of the bill's payments.
import type { Bill } from '@pos/contracts';
import type { CreditNoteTotals } from '@pos/domain';
import { api, Button, Dialog, Field, Form, formatClock, formatRupees, RequestError, useAction } from '@pos/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ApproverFields, BillDetails, DOC_NAMES, METHOD_NAMES, PaymentState, ShareDialog } from './billing.tsx';
import { useBranchId, useBusinessDate, useRefresh } from './data.ts';
import { useCan } from './session.ts';
import { Loading, PageTitle } from './shell.tsx';

function status(bill: Bill): { text: string; tone: string } {
  if (bill.status === 'void') return { text: 'Void', tone: 'text-quiet line-through' };
  if (bill.refund_due_paise) return { text: `${formatRupees(bill.refund_due_paise)} to hand back`, tone: 'text-late' };
  if (bill.due_paise) return { text: `${formatRupees(bill.due_paise)} due`, tone: 'text-wait' };
  if (bill.credited_paise) return { text: `${formatRupees(bill.credited_paise)} given back`, tone: 'text-quiet' };
  return { text: 'Paid', tone: 'text-brand' };
}

export function BillsPage() {
  const branchId = useBranchId();
  const today = useBusinessDate(); // after midnight it is still yesterday's business day
  const [date, setDate] = useState(today);
  const [number, setNumber] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const search = number.trim();
  const query = useQuery({
    queryKey: ['bills', 'find', branchId, search || date],
    queryFn: async () => {
      const where = search ? `number=${encodeURIComponent(search)}` : `date=${date}`;
      return (await api.get<{ bills: Bill[] }>(`/bills?branch_id=${branchId}&${where}`)).bills;
    },
  });
  const bills = query.data ?? [];
  const open = bills.find((b) => b.id === openId) ?? (search && bills.length === 1 ? bills[0] : undefined);
  const day = bills.filter((b) => b.status === 'issued');

  return (
    <>
      <PageTitle
        title="Bills"
        action={
          <div className="flex flex-wrap gap-2">
            <input
              type="search"
              aria-label="Bill number"
              placeholder="Bill number"
              value={number}
              onChange={(event) => setNumber(event.target.value)}
              className="min-h-12 w-40 rounded-base border border-line bg-white px-3"
            />
            <input
              type="date"
              aria-label="Day"
              value={date}
              max={today}
              onChange={(event) => setDate(event.target.value || today)}
              className="min-h-12 rounded-base border border-line bg-white px-3"
            />
          </div>
        }
      />
      {!query.data ? (
        <Loading query={query} />
      ) : !bills.length ? (
        <p className="text-quiet">{search ? `No bill with the number ${search}.` : 'No bills on this day.'}</p>
      ) : (
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
          <div className="grid gap-2">
            {!search && (
              <p className="text-sm text-quiet tabular-nums">
                {day.length} {day.length === 1 ? 'bill' : 'bills'},{' '}
                {formatRupees(day.reduce((a, b) => a + b.total_paise - b.credited_paise, 0))} after credit notes
              </p>
            )}
            <ul className="divide-y divide-line border-y border-line bg-white">
              {bills.map((bill) => {
                const { text, tone } = status(bill);
                return (
                  <li key={bill.id}>
                    <button
                      type="button"
                      aria-current={open?.id === bill.id}
                      onClick={() => setOpenId(bill.id)}
                      className="grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-4 px-4 py-3 text-left aria-[current=true]:bg-brand-soft"
                    >
                      <span className="font-medium tabular-nums">{bill.doc_number}</span>
                      <span className="text-right font-semibold tabular-nums">{formatRupees(bill.total_paise)}</span>
                      <span className="text-sm text-quiet">
                        {formatClock(bill.issued_at)}
                        {bill.table && `, table ${bill.table}`}
                      </span>
                      <span className={`text-right text-sm ${tone}`}>{text}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
          {open && <BillPanel key={open.id} bill={open} />}
        </div>
      )}
    </>
  );
}

function BillPanel({ bill }: { bill: Bill }) {
  const can = useCan();
  const print = useAction();
  const [dialog, setDialog] = useState<null | 'credit' | 'refund' | 'share'>(null);
  const left = bill.items.some((i) => i.credited_quantity < i.quantity);
  const takesCredit = bill.status === 'issued' && left && (bill.paid_paise > 0 || bill.credited_paise > 0);
  return (
    <article aria-label={`Bill ${bill.doc_number}`} className="grid gap-4 rounded-base border border-line bg-white p-4">
      <header>
        <p className="text-sm text-quiet">
          {DOC_NAMES[bill.doc_type]}, {formatClock(bill.issued_at)}
          {bill.table && `, table ${bill.table}`}
          {bill.issued_by && `, by ${bill.issued_by}`}
        </p>
        <h2 className="text-xl font-semibold tabular-nums">
          {bill.doc_number}, {formatRupees(bill.total_paise)}
        </h2>
        {bill.void_reason && <p className="text-late">Void: {bill.void_reason}</p>}
        {bill.buyer_name && (
          <p className="text-sm">
            To {bill.buyer_name}
            {bill.buyer_gstin && `, GSTIN ${bill.buyer_gstin}`}
          </p>
        )}
      </header>
      <BillDetails bill={bill} />
      {bill.payments.length > 0 && (
        <ul className="grid gap-1 text-sm" aria-label="Payments">
          {bill.payments
            .filter((p) => p.status === 'succeeded' || p.status === 'pending')
            .map((p) => (
              <li key={p.id} className="grid gap-0.5">
                <span className="flex justify-between gap-3">
                  <span>
                    {METHOD_NAMES[p.method]}
                    {p.reference && <span className="text-quiet"> {p.reference}</span>}
                    {p.recorded_by && <span className="text-quiet">, {p.recorded_by}</span>}
                    <PaymentState payment={p} />
                  </span>
                  <span className="tabular-nums">{formatRupees(p.amount_paise)}</span>
                </span>
                {bill.refunds
                  .filter((r) => r.payment_id === p.id)
                  .map((r) => (
                    <span key={r.id} className="flex justify-between gap-3 pl-4 text-quiet">
                      <span>
                        Handed back{r.by && ` by ${r.by}`}, {formatClock(r.created_at)}
                      </span>
                      <span className="tabular-nums">−{formatRupees(r.amount_paise)}</span>
                    </span>
                  ))}
              </li>
            ))}
        </ul>
      )}
      {bill.credit_notes.length > 0 && (
        <ul className="grid gap-2 text-sm" aria-label="Credit notes">
          {bill.credit_notes.map((c) => (
            <li key={c.id} className="rounded-base bg-surface p-3">
              <p className="flex justify-between gap-3 font-medium">
                <span>Credit note {c.doc_number}</span>
                <span className="tabular-nums">−{formatRupees(c.total_paise)}</span>
              </p>
              <p className="text-quiet">
                {c.items.map((i) => `${i.quantity} × ${i.description}`).join(', ')}. {c.reason}
                {c.issued_by && `, ${c.issued_by}`}
              </p>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {can('bills.create') && bill.status === 'issued' && (
          <Button
            look="link"
            disabled={print.busy}
            onClick={() => print.run(() => api.post(`/bills/${bill.id}/print`))}
          >
            Print again
          </Button>
        )}
        {can('bills.create') && bill.status === 'issued' && (
          <Button look="link" onClick={() => setDialog('share')}>
            Send to the guest
          </Button>
        )}
        {can('payments.record') && takesCredit && (
          <Button look="link" onClick={() => setDialog('credit')}>
            Give dishes back
          </Button>
        )}
      </div>
      {can('payments.record') && bill.refund_due_paise > 0 && (
        <Button onClick={() => setDialog('refund')}>Hand back {formatRupees(bill.refund_due_paise)}</Button>
      )}
      {print.error}
      {dialog === 'credit' && <CreditDialog bill={bill} onClose={() => setDialog(null)} />}
      {dialog === 'refund' && <RefundDialog bill={bill} onClose={() => setDialog(null)} />}
      {dialog === 'share' && <ShareDialog bill={bill} onClose={() => setDialog(null)} />}
    </article>
  );
}

/** Payments money can go back from here: confirmed by a person, with something left. */
const refundable = (bill: Bill, amount: number) =>
  bill.payments.filter((p) => p.status === 'succeeded' && p.verification !== 'gateway' && p.refundable_paise >= amount);

function CreditDialog({ bill, onClose }: { bill: Bill; onClose: () => void }) {
  const refresh = useRefresh('bills', 'shift');
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [approval, setApproval] = useState(false);
  const take = Object.entries(counts)
    .filter(([, quantity]) => quantity > 0)
    .map(([bill_item_id, quantity]) => ({ bill_item_id, quantity }));
  const preview = useQuery({
    queryKey: ['credit-preview', bill.id, take],
    enabled: take.length > 0,
    retry: false,
    queryFn: async () =>
      (await api.post<{ credit: CreditNoteTotals }>(`/bills/${bill.id}/credit-preview`, { items: take })).credit,
  });
  const total = take.length ? preview.data?.total_paise : undefined;
  const from = total ? refundable(bill, total) : [];
  const everything = () =>
    setCounts(Object.fromEntries(bill.items.map((i) => [i.id, i.quantity - i.credited_quantity])));

  return (
    <Dialog title={`Give back from ${bill.doc_number}`} onClose={onClose}>
      <Form
        submit={total ? `Give back ${formatRupees(total)}` : 'Choose dishes'}
        onSubmit={async (values) => {
          if (!total) throw new Error('Choose the dishes to give back.');
          try {
            await api.post(`/bills/${bill.id}/credit-notes`, {
              reason: values.reason,
              items: take,
              refund_payment_id: values.payment || null,
              ...(values.pin ? { approval: { staff_id: values.approver, pin: values.pin } } : {}),
            });
          } catch (caught) {
            if (caught instanceof RequestError && caught.code === 'APPROVAL_REQUIRED') setApproval(true);
            throw caught;
          }
          await refresh();
          onClose();
        }}
      >
        <fieldset className="grid gap-2">
          <legend className="mb-1 flex w-full items-center justify-between font-medium">
            Dishes
            <Button look="link" onClick={everything}>
              All of it
            </Button>
          </legend>
          {bill.items.map((item) => {
            const max = item.quantity - item.credited_quantity;
            const value = counts[item.id] ?? 0;
            const set = (next: number) => setCounts({ ...counts, [item.id]: Math.max(0, Math.min(max, next)) });
            return (
              <div key={item.id} className="flex min-h-12 items-center justify-between gap-3">
                <span className={max ? '' : 'text-quiet line-through'}>
                  {item.description}
                  {item.credited_quantity > 0 && (
                    <span className="block text-sm text-quiet">{item.credited_quantity} given back before</span>
                  )}
                </span>
                {max > 0 && (
                  <span className="flex items-center gap-1">
                    <Button
                      look="plain"
                      className="size-12"
                      aria-label={`One ${item.description} less`}
                      onClick={() => set(value - 1)}
                    >
                      −
                    </Button>
                    <output
                      className="min-w-12 text-center tabular-nums"
                      aria-label={`${item.description} to give back`}
                    >
                      {value} of {max}
                    </output>
                    <Button
                      look="plain"
                      className="size-12"
                      aria-label={`One ${item.description} more`}
                      onClick={() => set(value + 1)}
                    >
                      +
                    </Button>
                  </span>
                )}
              </div>
            );
          })}
        </fieldset>
        {preview.data && take.length > 0 && (
          <p className="flex justify-between rounded-base bg-surface p-3 tabular-nums">
            <span>
              {formatRupees(preview.data.taxable_paise)}
              {preview.data.tax_paise > 0 && ` + ${formatRupees(preview.data.tax_paise)} tax`}
              {preview.data.round_off_paise !== 0 && `, round off ${formatRupees(preview.data.round_off_paise)}`}
            </span>
            <strong>{formatRupees(preview.data.total_paise)}</strong>
          </p>
        )}
        {preview.error && (
          <p className="text-late">{preview.error instanceof RequestError ? preview.error.message : 'Try again.'}</p>
        )}
        <Field label="Why?" name="reason" maxLength={120} autoComplete="off" />
        {total !== undefined && (
          <fieldset className="grid gap-2">
            <legend className="mb-1 font-medium">The money</legend>
            {from.map((p, i) => (
              <label key={p.id} className="flex min-h-12 items-center gap-3 rounded-base border border-line px-3">
                <input
                  type="radio"
                  name="payment"
                  value={p.id}
                  defaultChecked={i === 0}
                  className="size-5 accent-brand"
                />
                Hand back by {METHOD_NAMES[p.method]}
                {p.method === 'cash' && ', from this till’s drawer'}
              </label>
            ))}
            <label className="flex min-h-12 items-center gap-3 rounded-base border border-line px-3">
              <input
                type="radio"
                name="payment"
                value=""
                defaultChecked={!from.length}
                className="size-5 accent-brand"
              />
              Not now; the bill shows it as owed
            </label>
          </fieldset>
        )}
        {approval && (
          <ApproverFields permission="payments.refund" note="A manager confirms money given back with their PIN." />
        )}
      </Form>
    </Dialog>
  );
}

function RefundDialog({ bill, onClose }: { bill: Bill; onClose: () => void }) {
  const refresh = useRefresh('bills', 'shift');
  const [approval, setApproval] = useState(false);
  const amount = bill.refund_due_paise;
  const from = refundable(bill, amount);
  return (
    <Dialog title={`Hand back ${formatRupees(amount)}`} onClose={onClose}>
      <Form
        submit={`Hand back ${formatRupees(amount)}`}
        onSubmit={async (values) => {
          try {
            await api.post(`/payments/${values.payment}/refunds`, {
              amount_paise: amount,
              reason: values.reason,
              ...(values.pin ? { approval: { staff_id: values.approver, pin: values.pin } } : {}),
            });
          } catch (caught) {
            if (caught instanceof RequestError && caught.code === 'APPROVAL_REQUIRED') setApproval(true);
            throw caught;
          }
          await refresh();
          onClose();
        }}
      >
        <p>The credit notes of {bill.doc_number} gave back more than was handed back. This settles it.</p>
        <fieldset className="grid gap-2">
          <legend className="mb-1 font-medium">From</legend>
          {from.map((p, i) => (
            <label key={p.id} className="flex min-h-12 items-center gap-3 rounded-base border border-line px-3">
              <input
                type="radio"
                name="payment"
                value={p.id}
                defaultChecked={i === 0}
                className="size-5 accent-brand"
              />
              {METHOD_NAMES[p.method]} payment of {formatRupees(p.amount_paise)}
            </label>
          ))}
          {!from.length && <p className="text-late">No single payment on this bill covers this amount.</p>}
        </fieldset>
        <Field label="Why?" name="reason" maxLength={120} autoComplete="off" />
        {approval && (
          <ApproverFields permission="payments.refund" note="A manager confirms money given back with their PIN." />
        )}
      </Form>
    </Dialog>
  );
}
