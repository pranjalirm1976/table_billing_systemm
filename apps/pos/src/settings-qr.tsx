import type { QrOrdering } from '@pos/contracts';
import { paiseToText, parseRupees } from '@pos/domain';
import { api, Button, Dialog, Field, Form, RadioGroup, Section, useAction } from '@pos/ui';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { encode } from 'uqr';
import { useBranchId, useQrOrdering, useRefresh } from './data.ts';
import { QrState } from './orders.tsx';
import { useMe } from './session.ts';
import { useSaved } from './settings.tsx';
import { SettingsTabs } from './settings-tabs.tsx';
import { Loading, PageTitle } from './shell.tsx';

type Code = NonNullable<QrOrdering['codes']>[number];

export function QrSettings() {
  const query = useQrOrdering();
  const [printing, setPrinting] = useState<Code[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const codes = query.data?.codes ?? [];
  const open = codes.find((c) => c.table_id === openId);

  useEffect(() => {
    if (!printing.length) return;
    const done = () => setPrinting([]);
    window.addEventListener('afterprint', done);
    window.print();
    return () => window.removeEventListener('afterprint', done);
  }, [printing]);

  return (
    <>
      <div className="print:hidden">
        <PageTitle title="Settings" />
        <SettingsTabs />
        {query.data ? (
          <>
            <Ordering qr={query.data} />
            <Section title="Codes" intro="Print one for every table. They keep working when you change the menu.">
              {codes.length ? (
                <>
                  <Button className="justify-self-start" onClick={() => setPrinting(codes)}>
                    Print {codes.length === 1 ? 'the code' : `all ${codes.length} codes`}
                  </Button>
                  <ul className="grid grid-cols-[repeat(auto-fill,minmax(5rem,1fr))] gap-2">
                    {codes.map((code) => (
                      <li key={code.table_id}>
                        <Button
                          look="plain"
                          className="w-full !px-2"
                          aria-label={`Code of table ${code.label}`}
                          onClick={() => setOpenId(code.table_id)}
                        >
                          {code.label}
                        </Button>
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <p>
                  <Link to="/settings/tables" className="font-semibold text-brand underline underline-offset-4">
                    Add tables
                  </Link>{' '}
                  first. Each of them gets its own code.
                </p>
              )}
            </Section>
          </>
        ) : (
          <Loading query={query} />
        )}
        {open && (
          <Dialog title={`Table ${open.label}`} onClose={() => setOpenId(null)}>
            <OneCode code={open} onPrint={() => setPrinting([open])} />
          </Dialog>
        )}
      </div>
      <PrintSheet codes={printing} />
    </>
  );
}

function Ordering({ qr }: { qr: QrOrdering }) {
  const branchId = useBranchId();
  const refresh = useRefresh('qr');
  const { run, busy, error } = useAction();
  const { mark, note } = useSaved();
  const save = async (change: object) => {
    await api.put(`/branches/${branchId}/qr-ordering`, change);
    await refresh();
  };
  const choose = (change: object) => run(() => save(change));
  return (
    <>
      <Section title="Ordering by phone" intro="Guests scan the code on their table and order without an app.">
        <QrState qr={qr} />
        {error}
        {!qr.enabled ? (
          <Button
            className="justify-self-start"
            disabled={busy || qr.state === 'plan'}
            onClick={() => choose({ enabled: true })}
          >
            Turn on QR ordering
          </Button>
        ) : (
          <>
            {qr.paused_until ? (
              <Button className="justify-self-start" disabled={busy} onClick={() => choose({ pause_minutes: 0 })}>
                Take orders again now
              </Button>
            ) : (
              <div className="grid gap-2">
                <h3 className="font-medium">Too much to do? Pause for</h3>
                <div className="flex flex-wrap gap-2">
                  {[15, 30, 60].map((minutes) => (
                    <Button
                      key={minutes}
                      look="plain"
                      disabled={busy}
                      onClick={() => choose({ pause_minutes: minutes })}
                    >
                      {minutes} minutes
                    </Button>
                  ))}
                </div>
              </div>
            )}
            <Button
              look="danger"
              className="justify-self-start"
              disabled={busy}
              onClick={() => choose({ enabled: false })}
            >
              Turn off QR ordering
            </Button>
          </>
        )}
      </Section>
      {qr.enabled && (
        <Section title="Accepting orders" intro="Protects you from jokes by people who are not at the table.">
          <Form
            submit="Save"
            secondary={note}
            onSubmit={async ({ approval_mode, max_order }) => {
              await save({ approval_mode, max_order_paise: parseRupees(max_order ?? '') });
              mark();
            }}
          >
            <RadioGroup
              label="Your staff accept"
              name="approval_mode"
              defaultValue={qr.approval_mode}
              options={[
                ['approve_first', 'The first order of each table. Later ones go through by themselves.'],
                ['approve_all', 'Every order'],
                ['auto', 'No order. Everything goes through by itself.'],
              ]}
            />
            <Field
              label="Always ask when an order is above ₹"
              name="max_order"
              inputMode="decimal"
              defaultValue={paiseToText(qr.max_order_paise)}
            />
          </Form>
        </Section>
      )}
    </>
  );
}

function OneCode({ code, onPrint }: { code: Code; onPrint: () => void }) {
  const refresh = useRefresh('qr');
  const { run, busy, error } = useAction();
  const [asking, setAsking] = useState(false);
  return (
    <div className="grid justify-items-start gap-4">
      <QrImage url={code.url} className="w-56" />
      <div className="flex flex-wrap gap-2">
        <Button onClick={onPrint}>Print this code</Button>
        <a
          href={code.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex min-h-12 items-center rounded-base border border-line px-4 font-semibold hover:border-quiet"
        >
          See what guests see
        </a>
      </div>
      <div className="grid w-full justify-items-start gap-3 border-t border-line pt-4">
        {asking ? (
          <>
            <p>The printed code on table {code.label} stops working at once. Print the new one afterwards.</p>
            {error}
            <Button
              look="danger"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await api.post(`/tables/${code.table_id}/qr-code/rotate`);
                  await refresh();
                  setAsking(false);
                })
              }
            >
              Replace the code of table {code.label}
            </Button>
          </>
        ) : (
          <Button look="link" onClick={() => setAsking(true)}>
            Someone misuses this code
          </Button>
        )}
      </div>
    </div>
  );
}

/** Drawn as one shape, so it stays sharp on every printer. */
export function QrImage({ url, className }: { url: string; className?: string }) {
  // Four empty modules around the code belong to it: scanners need them.
  const { data, size } = encode(url, { ecc: 'M', border: 4 });
  const path = data.flatMap((row, y) => row.flatMap((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : []))).join('');
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label="QR code"
      shapeRendering="crispEdges"
      className={className}
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

/** Six cards on an A4 sheet, with lines to cut along. */
function PrintSheet({ codes }: { codes: Code[] }) {
  const me = useMe();
  return (
    <ul className="hidden grid-cols-2 bg-white print:grid" data-testid="print-sheet">
      {codes.map((code) => (
        <li
          key={code.table_id}
          className="grid h-[90mm] break-inside-avoid grid-rows-[auto_1fr_auto] justify-items-center overflow-hidden border border-dashed border-line p-[5mm] text-center"
        >
          <p>
            <span className="block truncate text-base">{me.restaurant.name}</span>
            <span className="block text-3xl leading-tight font-semibold">Table {code.label}</span>
          </p>
          <QrImage url={code.url} className="h-[52mm]" />
          <p className="text-sm leading-snug">
            Scan to see the menu and order
            <span lang="hi" className="block">
              मेन्यू देखने और ऑर्डर करने के लिए स्कैन करें
            </span>
          </p>
        </li>
      ))}
    </ul>
  );
}
