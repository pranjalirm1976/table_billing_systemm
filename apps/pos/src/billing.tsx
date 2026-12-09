// The bill on the table screen: issue it, take the money, and the table frees itself.
// Budget: occupied table to paid in cash in 4 taps (table, Bill, Cash, exact amount).
import type { Bill, BillPreview, BillShare, GatewayQr, Payment, PaymentMethod } from '@pos/contracts';
import { parseRupees, splitEqually } from '@pos/domain';
import {
  api,
  apiUrl,
  Button,
  Dialog,
  Field,
  Form,
  formatClock,
  formatRupees,
  Notice,
  newKey,
  RequestError,
  useAction,
} from '@pos/ui';
import { useEffect, useRef, useState } from 'react';
import { useApprovers, useBillPreview, useGateway, useRefresh, useSessionBills, useShift } from './data.ts';
import { useCan, useMe } from './session.ts';
import { QrImage } from './settings-qr.tsx';

export const DOC_NAMES = { tax_invoice: 'Tax invoice', bill_of_supply: 'Bill of supply', receipt: 'Receipt' };
export const METHOD_NAMES: Record<PaymentMethod, string> = { cash: 'Cash', upi: 'UPI', card: 'Card', other: 'Other' };

const useBillRefresh = () => useRefresh('bills', 'bill-preview', 'floor', 'visit', 'shift');

/**
 * The change to give back. It belongs to the table screen, not the bill: paying the last bill
 * frees the table and the bill leaves the screen, but the cashier still has to count the change.
 */
export function ChangeDue({ paise, onDone }: { paise: number; onDone: () => void }) {
  return (
    <div className="grid gap-3 rounded-base bg-brand-soft p-4 text-brand-dark" role="alert">
      <p className="text-2xl font-semibold tabular-nums">Give {formatRupees(paise)} change</p>
      <Button onClick={onDone}>Done</Button>
    </div>
  );
}

export function Settle({
  visitId,
  label,
  waiting,
  onChange,
}: {
  visitId: string;
  label: string;
  waiting: boolean;
  onChange: (paise: number) => void;
}) {
  const can = useCan();
  const bills = useSessionBills(visitId);
  const unbilled = bills.data?.unbilled_items ?? 0;
  const preview = useBillPreview(visitId, can('bills.create') && unbilled > 0 && !waiting);
  const [options, setOptions] = useState(false);
  const [closing, setClosing] = useState(false);
  if (!bills.data) return null;
  const standing = bills.data.bills.filter((b) => b.status === 'issued');
  const due = standing.reduce((a, b) => a + b.due_paise, 0);
  const unpaid = unbilled > 0 || due > 0;
  const nothing = !unbilled && !bills.data.bills.length;

  return (
    <section aria-label="Bill" className="grid gap-3 border-t border-line pt-3">
      {standing.map((bill) => (
        <BillCard key={bill.id} bill={bill} onChange={onChange} />
      ))}
      {unbilled > 0 && can('bills.create') && (
        <div className="grid gap-2">
          {waiting ? (
            <p className="text-wait">Accept or reject the waiting order before billing.</p>
          ) : (
            <IssueButton visitId={visitId} preview={preview.data} error={preview.error} />
          )}
          {!waiting && preview.data && (
            <Button look="link" className="justify-self-start" onClick={() => setOptions(true)}>
              Discount, split or GSTIN
            </Button>
          )}
        </div>
      )}
      {nothing && can('tables.operate') && <FreeButton visitId={visitId} label={label} />}
      {unpaid && can('bills.void') && (
        <Button look="link" className="justify-self-start !text-quiet" onClick={() => setClosing(true)}>
          Guests left without paying
        </Button>
      )}
      {options && preview.data && (
        <BillOptions visitId={visitId} preview={preview.data} onClose={() => setOptions(false)} />
      )}
      {closing && <UnpaidDialog visitId={visitId} label={label} onClose={() => setClosing(false)} />}
    </section>
  );
}

/** One tap: the bill that the button names, with its total, or nothing if the table changed. */
function IssueButton({ visitId, preview, error }: { visitId: string; preview?: BillPreview; error: Error | null }) {
  const refresh = useBillRefresh();
  const { run, busy, error: failed } = useAction();
  if (!preview) {
    return error ? (
      <Notice tone="late">{error instanceof RequestError ? error.message : 'The bill could not be worked out.'}</Notice>
    ) : null;
  }
  return (
    <>
      <Button
        className="w-full text-lg tabular-nums"
        disabled={busy}
        onClick={() =>
          run(async () => {
            try {
              await api.post(`/sessions/${visitId}/bills`, { expected_total_paise: preview.total_paise });
            } finally {
              await refresh(); // also when the table changed: the button then shows the new total
            }
          })
        }
      >
        Bill {formatRupees(preview.total_paise)}
      </Button>
      {failed}
    </>
  );
}

function FreeButton({ visitId, label }: { visitId: string; label: string }) {
  const refresh = useRefresh('floor', 'orders');
  const { run, busy, error } = useAction();
  return (
    <>
      <Button
        look="plain"
        className="justify-self-start"
        disabled={busy}
        onClick={() =>
          run(async () => {
            await api.post(`/sessions/${visitId}/close`, {});
            await refresh();
          })
        }
      >
        Nothing ordered, free {label.includes('+') ? 'tables' : 'table'} {label}
      </Button>
      {error}
    </>
  );
}

// ── One bill ────────────────────────────────────────────────────────────────

function BillCard({ bill, onChange }: { bill: Bill; onChange: (paise: number) => void }) {
  const can = useCan();
  const [voiding, setVoiding] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [open, setOpen] = useState(false);
  const print = useAction();
  return (
    <article className="grid gap-3 rounded-base border border-line bg-white p-3" aria-label={`Bill ${bill.doc_number}`}>
      <header className="flex items-baseline justify-between gap-3">
        <button type="button" className="text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
          <span className="block text-sm text-quiet">
            {DOC_NAMES[bill.doc_type]} {bill.doc_number}, {formatClock(bill.issued_at)}
          </span>
          <span className="text-2xl font-semibold tabular-nums">{formatRupees(bill.total_paise)}</span>
        </button>
        {bill.due_paise === 0 ? (
          <span className="font-semibold text-brand">Paid</span>
        ) : (
          bill.paid_paise > 0 && <span className="text-wait tabular-nums">{formatRupees(bill.due_paise)} due</span>
        )}
      </header>
      {open && <BillDetails bill={bill} />}
      {bill.payments.length > 0 && (
        <ul className="grid gap-1 text-sm">
          {bill.payments.filter(shown).map((p) => (
            <li key={p.id} className="flex justify-between gap-3">
              <span>
                {METHOD_NAMES[p.method]}
                {p.reference && <span className="text-quiet"> {p.reference}</span>}
                {p.tip_paise > 0 && <span className="text-quiet">, tip {formatRupees(p.tip_paise)}</span>}
                <PaymentState payment={p} />
              </span>
              <span className="tabular-nums">{formatRupees(p.amount_paise)}</span>
            </li>
          ))}
        </ul>
      )}
      {bill.due_paise > 0 && can('payments.record') && <PaymentPad bill={bill} onChange={onChange} />}
      <div className="flex flex-wrap gap-x-4">
        {can('bills.create') && (
          <Button
            look="link"
            disabled={print.busy}
            onClick={() => print.run(() => api.post(`/bills/${bill.id}/print`))}
          >
            Print again
          </Button>
        )}
        {can('bills.create') && (
          <Button look="link" onClick={() => setSharing(true)}>
            Send to the guest
          </Button>
        )}
        {can('bills.void') && bill.paid_paise === 0 && (
          <Button look="link" className="!text-late" onClick={() => setVoiding(true)}>
            Void
          </Button>
        )}
      </div>
      {print.error}
      {voiding && <VoidDialog bill={bill} onClose={() => setVoiding(false)} />}
      {sharing && <ShareDialog bill={bill} onClose={() => setSharing(false)} />}
    </article>
  );
}

export function BillDetails({ bill }: { bill: Bill }) {
  const row = (label: string, paise: number, strong = false) => (
    <p key={label} className={`flex justify-between gap-3 ${strong ? 'font-semibold' : ''}`}>
      <span>{label}</span>
      <span className="tabular-nums">{formatRupees(paise)}</span>
    </p>
  );
  return (
    <div className="grid gap-1 border-y border-line py-2 text-sm">
      {bill.items.map((item) => (
        <p key={item.id} className="flex justify-between gap-3">
          <span>
            {item.quantity} × {item.description}
          </span>
          <span className="tabular-nums">{formatRupees(item.gross_paise)}</span>
        </p>
      ))}
      <div className="mt-1 grid gap-1 border-t border-line pt-1 text-quiet">
        {bill.discount_paise > 0 &&
          row(`Discount${bill.discount_reason ? `, ${bill.discount_reason}` : ''}`, -bill.discount_paise)}
        {bill.taxes.map((t) => row(`${t.component.toUpperCase()} ${t.rate_bps / 100}%`, t.amount_paise))}
        {bill.round_off_paise !== 0 && row('Round off', bill.round_off_paise)}
      </div>
    </div>
  );
}

// ── Taking the money ────────────────────────────────────────────────────────

/** Notes a guest is likely to hand over for this amount: the exact sum first. */
function cashChoices(due: number) {
  const up = (step: number) => Math.ceil(due / step) * step;
  return [...new Set([due, up(10000), up(50000), up(200000)])].filter((v) => v >= due).slice(0, 4);
}

function PaymentPad({ bill, onChange }: { bill: Bill; onChange: (paise: number) => void }) {
  const me = useMe();
  const [method, setMethod] = useState<PaymentMethod | null>(null);
  const [amount, setAmount] = useState(bill.due_paise);
  const [parts, setParts] = useState(1);
  const refresh = useBillRefresh();
  const { run, busy, error } = useAction();
  const shift = useShift(Boolean(me.device));
  const gateway = useGateway();
  const [ownQr, setOwnQr] = useState(false);
  const due = bill.due_paise;
  const share = Math.min(amount, due);

  const pay = (body: { method: PaymentMethod; cash_tendered_paise?: number; reference?: string | null }) =>
    run(async () => {
      const answer = await api.post<{ change_paise: number }>(`/bills/${bill.id}/payments`, {
        id: newKey(),
        amount_paise: share,
        ...body,
      });
      if (answer.change_paise > 0) onChange(answer.change_paise);
      setMethod(null);
      await refresh();
    });

  return (
    <div className="grid gap-3">
      {share < due && (
        <p className="text-sm text-quiet">
          Taking {formatRupees(share)} of {formatRupees(due)}.
        </p>
      )}
      <fieldset aria-label="Paid with" className="grid grid-cols-3 gap-2">
        {(['cash', 'upi', 'card'] as const).map((m) => (
          <Button
            key={m}
            look={method === m ? 'primary' : 'plain'}
            aria-pressed={method === m}
            onClick={() => setMethod(m)}
          >
            {METHOD_NAMES[m]}
          </Button>
        ))}
      </fieldset>
      {method === 'cash' &&
        (shift.data === null || !me.device ? (
          <OpenDrawer />
        ) : (
          <div className="grid gap-2">
            <p className="text-sm text-quiet">Cash handed over</p>
            <div className="grid grid-cols-2 gap-2">
              {cashChoices(share).map((tendered) => (
                <Button
                  key={tendered}
                  look={tendered === share ? 'primary' : 'plain'}
                  className="tabular-nums"
                  disabled={busy}
                  onClick={() => pay({ method: 'cash', cash_tendered_paise: tendered })}
                >
                  {tendered === share ? `${formatRupees(tendered)} exact` : formatRupees(tendered)}
                </Button>
              ))}
            </div>
          </div>
        ))}
      {method === 'upi' &&
        (gateway.data?.provider && !ownQr ? (
          <GatewayUpi bill={bill} amount={share} onOwn={() => setOwnQr(true)} />
        ) : (
          <UpiPay bill={bill} amount={share} busy={busy} onPaid={(reference) => pay({ method: 'upi', reference })} />
        ))}
      {method === 'card' && (
        <Form
          submit={`Card paid ${formatRupees(share)}`}
          onSubmit={({ reference }) => pay({ method: 'card', reference: reference || null })}
        >
          <Field label="Slip number, if you like" name="reference" autoComplete="off" maxLength={60} />
        </Form>
      )}
      {error}
      <details className="text-sm">
        <summary className="text-quiet">Pay part of it, or split equally</summary>
        <div className="mt-2 grid gap-3">
          <label className="grid gap-1">
            Amount now (₹)
            <input
              inputMode="decimal"
              defaultValue={(due / 100).toString()}
              onChange={(event) => {
                const value = parseRupees(event.target.value);
                if (value !== null && value > 0) setAmount(value);
              }}
              className="min-h-12 rounded-base border border-line px-3 tabular-nums"
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <span>Split equally between</span>
            {[2, 3, 4, 5, 6].map((n) => (
              <Button
                key={n}
                look={parts === n ? 'primary' : 'plain'}
                className="!min-h-10 min-w-10"
                onClick={() => {
                  setParts(n);
                  setAmount(splitEqually(due, n)[0] ?? due);
                }}
              >
                {n}
              </Button>
            ))}
          </div>
          {parts > 1 && (
            <p className="text-quiet tabular-nums">
              {splitEqually(due, parts)
                .map((p) => formatRupees(p))
                .join(' + ')}
            </p>
          )}
        </div>
      </details>
    </div>
  );
}

/** Payments worth a line: money in, money waiting, money to hand back. */
const shown = (p: Payment) => p.status === 'succeeded' || p.status === 'pending';

export function PaymentState({ payment }: { payment: Payment }) {
  if (payment.status === 'pending') return <span className="text-wait">, waiting for the gateway</span>;
  if (payment.is_excess) {
    return (
      <span className="text-late">
        , extra: hand it back{payment.verification === 'gateway' && ' from the gateway'}
      </span>
    );
  }
  if (payment.verification === 'gateway') return <span className="text-quiet">, confirmed by the gateway</span>;
  return null;
}

/**
 * The gateway's QR for this amount. It appears as soon as UPI is chosen, and the bill turns
 * paid by itself when the gateway confirms; nobody has to look at a phone.
 */
function GatewayUpi({ bill, amount, onOwn }: { bill: Bill; amount: number; onOwn: () => void }) {
  const [qr, setQr] = useState<GatewayQr | null>(null);
  const [error, setError] = useState('');
  const asked = useRef(false);
  const refresh = useBillRefresh();
  const check = useAction();
  const make = () =>
    api
      .post<GatewayQr>(`/bills/${bill.id}/payment-qr`, { amount_paise: amount })
      .then((answer) => {
        setQr(answer);
        setError('');
      })
      .catch((caught) => setError(caught instanceof RequestError ? caught.message : 'The QR could not be made.'));
  useEffect(() => {
    if (asked.current) return; // once, also when React renders twice while developing
    asked.current = true;
    void make();
  });
  return (
    <div className="grid gap-3">
      {qr ? (
        <div className="grid justify-items-center gap-1">
          <QrImage url={qr.upi} className="size-48" />
          <p className="text-sm text-quiet" role="status">
            Waiting for {formatRupees(qr.amount_paise)}. The bill turns paid by itself.
          </p>
        </div>
      ) : (
        !error && <p className="text-quiet">Making the QR</p>
      )}
      {error && <Notice tone="late">{error}</Notice>}
      <div className="flex flex-wrap gap-x-4">
        {qr && (
          <Button
            look="link"
            disabled={check.busy}
            onClick={() =>
              check.run(async () => {
                await api.post(`/payments/${qr.payment_id}/check`);
                await refresh();
              })
            }
          >
            Check now
          </Button>
        )}
        {error && (
          <Button look="link" onClick={() => void make()}>
            Try again
          </Button>
        )}
        <Button look="link" className="!text-quiet" onClick={onOwn}>
          Use our own UPI QR instead
        </Button>
      </div>
      {check.error}
    </div>
  );
}

/** The restaurant's own UPI QR, with the amount filled in. Staff confirm it arrived. */
function UpiPay({
  bill,
  amount,
  busy,
  onPaid,
}: {
  bill: Bill;
  amount: number;
  busy: boolean;
  onPaid: (reference: string | null) => void;
}) {
  const me = useMe();
  const branch = me.branches[0];
  const [reference, setReference] = useState('');
  const vpa = branch?.upi_vpa;
  const url = vpa
    ? `upi://pay?${new URLSearchParams({
        pa: vpa,
        pn: me.restaurant.name,
        am: (amount / 100).toFixed(2),
        cu: 'INR',
        tn: `Bill ${bill.doc_number}`,
      })}`
    : null;
  return (
    <div className="grid gap-3">
      {url ? (
        <div className="grid justify-items-center gap-1">
          <QrImage url={url} className="size-48" />
          <p className="text-sm text-quiet">
            {vpa}, {formatRupees(amount)}
          </p>
        </div>
      ) : (
        <p className="text-sm text-quiet">Add your UPI ID under Settings to show a QR code with the amount.</p>
      )}
      <p className="text-sm">Check that the money arrived on your phone or soundbox. A screenshot is not proof.</p>
      <label className="grid gap-1 text-sm">
        UPI reference, if you like
        <input
          value={reference}
          onChange={(event) => setReference(event.target.value)}
          inputMode="numeric"
          maxLength={60}
          className="min-h-12 rounded-base border border-line px-3"
        />
      </label>
      <Button disabled={busy} onClick={() => onPaid(reference.trim() || null)}>
        {formatRupees(amount)} received by UPI
      </Button>
    </div>
  );
}

/** Cash needs a counted drawer. Opening it is part of paying, not a trip to another page. */
function OpenDrawer() {
  const me = useMe();
  const refresh = useRefresh('shift');
  if (!me.device) return <Notice tone="wait">Cash is taken on a till, where the drawer is.</Notice>;
  return (
    <Form
      submit="Open the drawer"
      onSubmit={async ({ float }) => {
        await api.post('/shifts', { opening_float_paise: parseRupees(float ?? '') ?? 0 });
        await refresh();
      }}
    >
      <p className="text-sm text-quiet">No shift is open on this till. Count the cash in the drawer first.</p>
      <Field label="Cash in the drawer now (₹)" name="float" inputMode="decimal" defaultValue="0" autoFocus />
    </Form>
  );
}

// ── Less frequent ───────────────────────────────────────────────────────────

function VoidDialog({ bill, onClose }: { bill: Bill; onClose: () => void }) {
  const refresh = useBillRefresh();
  return (
    <Dialog title={`Void bill ${bill.doc_number}`} onClose={onClose}>
      <Form
        look="danger"
        submit={`Void ${bill.doc_number}`}
        onSubmit={async ({ reason, reissue }) => {
          await api.post(`/bills/${bill.id}/void`, { reason, reissue: reissue === 'on' });
          await refresh();
          onClose();
        }}
      >
        <p>
          The number {bill.doc_number} stays used and the bill stays on record as void. The table can order again, and
          its new bill gets a new number.
        </p>
        <Field label="Why?" name="reason" maxLength={120} autoComplete="off" autoFocus />
        <label className="flex min-h-12 items-center gap-3">
          <input type="checkbox" name="reissue" className="size-5 accent-brand" />
          Issue the same bill again at once, with a new number
        </label>
      </Form>
    </Dialog>
  );
}

function UnpaidDialog({ visitId, label, onClose }: { visitId: string; label: string; onClose: () => void }) {
  const refresh = useRefresh('floor', 'orders', 'bills');
  return (
    <Dialog title={`Close table ${label} without payment`} onClose={onClose}>
      <Form
        look="danger"
        submit="Close without payment"
        onSubmit={async ({ reason }) => {
          await api.post(`/sessions/${visitId}/close`, { unpaid_reason: reason });
          await refresh();
          onClose();
        }}
      >
        <p>The bill stays as it is, unpaid, and the owner sees it with your name and the reason.</p>
        <Field label="What happened?" name="reason" maxLength={120} autoComplete="off" autoFocus />
      </Form>
    </Dialog>
  );
}

/** A discount, a split by dish, or a business guest's GSTIN. The preview shows the result. */
function BillOptions({ visitId, preview, onClose }: { visitId: string; preview: BillPreview; onClose: () => void }) {
  const refresh = useBillRefresh();
  const lines = preview.bills.flatMap((b) => b.items);
  const [percent, setPercent] = useState<number | null>(null);
  const [split, setSplit] = useState(false);
  const [owner, setOwner] = useState<Record<string, number>>({}); // dish → part, one unit at a time
  const [shown, setShown] = useState<BillPreview>(preview);
  const [approval, setApproval] = useState<{ needed: boolean; limit: number }>({ needed: false, limit: 0 });
  const { run, busy, error } = useAction();
  const docType = preview.bills[0]?.doc_type;

  const units = lines.flatMap((l) =>
    Array.from({ length: l.quantity }, (_, i) => ({ key: `${l.order_item_id}:${i}`, line: l })),
  );
  const partOf = (key: string) => owner[key] ?? 0;
  const parts = () => {
    const groups = [0, 1].map((p) => {
      const counts = new Map<string, number>();
      for (const u of units)
        if (partOf(u.key) === p) counts.set(u.line.order_item_id, (counts.get(u.line.order_item_id) ?? 0) + 1);
      return { items: [...counts].map(([order_item_id, quantity]) => ({ order_item_id, quantity })) };
    });
    return groups.filter((g) => g.items.length);
  };
  const body = (reason: string) => ({
    ...(split ? { mode: 'by_item', parts: parts() } : {}),
    discount: percent ? { kind: 'percent', value: percent * 100, reason } : null,
  });

  return (
    <Dialog title="Bill options" onClose={onClose}>
      <Form
        submit={
          busy
            ? 'Working'
            : `Issue ${shown.bills.length > 1 ? `${shown.bills.length} bills` : 'bill'} ${formatRupees(shown.total_paise)}`
        }
        onSubmit={async (values) => {
          const reason = values.reason?.trim() || 'Discount';
          const buyer = values.buyer_name?.trim()
            ? { name: values.buyer_name.trim(), gstin: values.buyer_gstin?.trim() || null }
            : null;
          const request = { ...body(reason), buyer };
          const fresh = await api.post<BillPreview>(`/sessions/${visitId}/bill-preview`, request);
          setShown(fresh);
          const pin = values.pin ? { approval: { staff_id: values.approver, pin: values.pin } } : {};
          try {
            await api.post(`/sessions/${visitId}/bills`, {
              ...request,
              ...pin,
              expected_total_paise: fresh.total_paise,
            });
          } catch (caught) {
            if (caught instanceof RequestError && caught.code === 'APPROVAL_REQUIRED') {
              setApproval((before) =>
                before.needed
                  ? before
                  : { needed: true, limit: (caught.details as { limit_bps?: number })?.limit_bps ?? 0 },
              );
            }
            throw caught;
          }
          await refresh();
          onClose();
        }}
      >
        <fieldset className="grid gap-2">
          <legend className="mb-1 font-medium">Discount</legend>
          <div className="flex flex-wrap gap-2">
            {[null, 5, 10, 15, 20].map((p) => (
              <Button
                key={p ?? 0}
                look={percent === p ? 'primary' : 'plain'}
                onClick={() =>
                  run(async () => {
                    setPercent(p);
                    const next = {
                      ...(split ? { mode: 'by_item', parts: parts() } : {}),
                      discount: p ? { kind: 'percent', value: p * 100, reason: 'Preview' } : null,
                    };
                    setShown(await api.post<BillPreview>(`/sessions/${visitId}/bill-preview`, next));
                  })
                }
              >
                {p ? `${p}%` : 'None'}
              </Button>
            ))}
          </div>
          {percent !== null && (
            <Field label="Reason for the discount" name="reason" maxLength={120} autoComplete="off" />
          )}
          {approval.needed && (
            <ApproverFields
              permission="bills.discount"
              note={`${approval.limit ? `Your limit is ${approval.limit / 100}%.` : 'You cannot give this discount yourself.'} A manager confirms with their PIN.`}
            />
          )}
        </fieldset>

        <fieldset className="grid gap-2">
          <legend className="mb-1 font-medium">Split</legend>
          <label className="flex min-h-12 items-center gap-3">
            <input
              type="checkbox"
              checked={split}
              onChange={(event) => setSplit(event.target.checked)}
              className="size-5 accent-brand"
            />
            Two bills, by dish
          </label>
          {split && (
            <ul className="grid gap-1">
              {units.map((u) => (
                <li key={u.key} className="flex items-center justify-between gap-3">
                  <span>{u.line.description}</span>
                  <span className="flex gap-1">
                    {[0, 1].map((p) => (
                      <Button
                        key={p}
                        look={partOf(u.key) === p ? 'primary' : 'plain'}
                        className="!min-h-10 min-w-12"
                        aria-label={`${u.line.description} on bill ${p + 1}`}
                        onClick={() => setOwner({ ...owner, [u.key]: p })}
                      >
                        {p + 1}
                      </Button>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="text-sm text-quiet">To split one amount equally, issue one bill and take several payments.</p>
        </fieldset>

        {docType === 'tax_invoice' && (
          <fieldset className="grid gap-2">
            <legend className="mb-1 font-medium">Business guest</legend>
            <Field label="Name on the bill" name="buyer_name" maxLength={120} autoComplete="off" />
            <Field label="Their GSTIN" name="buyer_gstin" maxLength={15} autoComplete="off" />
          </fieldset>
        )}

        <div className="grid gap-1 rounded-base bg-surface p-3 tabular-nums">
          {shown.bills.map((b, i) => (
            <p key={b.items.map((x) => x.order_item_id).join() + String(i)} className="flex justify-between">
              <span>
                {shown.bills.length > 1 ? `Bill ${i + 1}` : 'Total'}
                {b.discount_paise ? `, less ${formatRupees(b.discount_paise)}` : ''}
              </span>
              <span className="font-semibold">{formatRupees(b.total_paise)}</span>
            </p>
          ))}
        </div>
        {error}
      </Form>
    </Dialog>
  );
}

/** Above the cashier's own limit: a manager taps their name and types their PIN on this screen. */
export function ApproverFields({
  permission,
  note,
}: {
  permission: 'bills.discount' | 'payments.refund';
  note: string;
}) {
  const me = useMe();
  // Somebody else: the person asking has just been told they cannot do this alone.
  const others = useApprovers(true, permission).data?.filter((a) => a.id !== me.staff.id);
  const [approverId, setApproverId] = useState('');
  return (
    <fieldset className="grid gap-3 rounded-base bg-wait-soft p-4">
      <legend className="sr-only">Manager approval</legend>
      <p className="text-wait">{note}</p>
      {others && !others.length && <p>Nobody here can confirm this. Give a manager or owner a PIN under Staff.</p>}
      <div className="flex flex-wrap gap-2">
        {others?.map((a) => (
          <Button
            key={a.id}
            look="plain"
            aria-pressed={approverId === a.id}
            className={approverId === a.id ? '!border-ink !bg-ink !text-white' : ''}
            onClick={() => setApproverId(a.id)}
          >
            {a.display_name}
          </Button>
        ))}
      </div>
      <input type="hidden" name="approver" value={approverId} />
      {approverId && (
        <input
          aria-label="Manager’s PIN"
          name="pin"
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={6}
          autoFocus
          className="min-h-12 rounded-base border border-line bg-white px-3 text-xl tracking-[0.3em]"
        />
      )}
    </fieldset>
  );
}

/**
 * The guest's own copy: a code to scan from the screen, a WhatsApp message, or the PDF.
 * The phone number goes into the link only; it is not stored.
 */
export function ShareDialog({ bill, onClose }: { bill: Bill; onClose: () => void }) {
  const [share, setShare] = useState<BillShare | null>(null);
  const [phone, setPhone] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    api
      .post<BillShare>(`/bills/${bill.id}/share`, {})
      .then(setShare)
      .catch((caught) => setError(caught instanceof RequestError ? caught.message : 'Try again.'));
  }, [bill.id]);
  const digits = phone.replace(/\D/g, '').slice(-10);
  const valid = /^[6-9]\d{9}$/.test(digits);
  return (
    <Dialog title={`Receipt ${bill.doc_number}`} onClose={onClose}>
      <div className="grid gap-4">
        {share && (
          <>
            <div className="grid justify-items-center gap-1">
              <QrImage url={share.url} className="size-48" />
              <p className="text-sm text-quiet">The guest scans this to open the receipt on their phone.</p>
            </div>
            <label className="grid gap-1">
              Guest’s mobile number
              <input
                value={phone}
                onChange={(event) => setPhone(event.target.value)}
                inputMode="tel"
                autoComplete="off"
                placeholder="98765 43210"
                className="min-h-12 rounded-base border border-line px-3 tabular-nums"
              />
            </label>
            <a
              href={`https://wa.me/${valid ? `91${digits}` : ''}?text=${encodeURIComponent(share.whatsapp_text)}`}
              target="_blank"
              rel="noreferrer"
              className="grid min-h-12 place-items-center rounded-base bg-brand px-4 font-semibold text-white"
            >
              {valid ? `Send on WhatsApp to ${digits}` : 'Send on WhatsApp'}
            </a>
            <a
              href={apiUrl(`/bills/${bill.id}/pdf`)}
              target="_blank"
              rel="noreferrer"
              className="font-semibold underline"
            >
              Open the PDF
            </a>
          </>
        )}
        {error && <Notice tone="late">{error}</Notice>}
      </div>
    </Dialog>
  );
}
