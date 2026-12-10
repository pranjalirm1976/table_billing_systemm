import type { TaxGroup, TaxRate, TaxRegistration } from '@pos/contracts';
import { STATES } from '@pos/contracts/values';
import { api, Button, Dialog, Field, Form, formatDate, RadioGroup, Section, Select, useAction } from '@pos/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useRefresh, useTaxGroups } from './data.ts';
import { useMe } from './session.ts';
import { useSaved } from './settings.tsx';
import { SettingsTabs } from './settings-tabs.tsx';
import { Loading, PageTitle } from './shell.tsx';

export function TaxSettings() {
  return (
    <>
      <PageTitle title="Settings" />
      <SettingsTabs />
      <Gst />
      <Rates />
      <MenuPrices />
    </>
  );
}

const inIndia = (days = 0) =>
  new Date(Date.now() + days * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const percent = (bps: number) => `${bps / 100}%`;
/** '2.5' → 250. Null when it is not a percentage. */
const readPercent = (text = '') => {
  const match = text
    .replace('%', '')
    .trim()
    .match(/^(\d{1,3})(?:\.(\d{1,2}))?$/);
  return match ? Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0')) : null;
};
const describe = (rate: TaxRate) =>
  rate.kind === 'vat'
    ? `VAT ${percent(rate.rate_bps)}`
    : `GST ${percent(rate.rate_bps)}, half as CGST and half as SGST`;

function Rates() {
  const query = useTaxGroups();
  const [open, setOpen] = useState<'new' | TaxGroup | null>(null);
  return (
    <Section
      title="Tax rates"
      intro="Enter what your accountant tells you. A future change can be entered ahead and starts by itself."
    >
      {query.data ? (
        <>
          {query.data.length > 0 && (
            <ul className="divide-y divide-line border-y border-line bg-white">
              {query.data.map((tax) => (
                <li key={tax.id} className="flex items-center justify-between gap-4 px-4 py-3">
                  <span>
                    <span className="font-semibold">{tax.name}</span>
                    {tax.is_default && query.data.length > 1 && <span className="text-quiet"> (default)</span>}
                    <span className="block text-sm text-quiet">
                      {tax.current ? describe(tax.current) : tax.planned ? 'Not started yet' : 'No rate'}
                    </span>
                    {tax.planned && (
                      <span className="block text-sm">
                        {describe(tax.planned)}, from {formatDate(tax.planned.effective_from)}
                      </span>
                    )}
                  </span>
                  <Button look="plain" aria-label={`Edit ${tax.name}`} onClick={() => setOpen(tax)}>
                    Edit
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <Button className="justify-self-start" onClick={() => setOpen('new')}>
            Add tax
          </Button>
        </>
      ) : (
        <Loading query={query} />
      )}
      {open && (
        <Dialog title={open === 'new' ? 'Add tax' : open.name} onClose={() => setOpen(null)}>
          {open === 'new' ? (
            <NewTax onSaved={() => setOpen(null)} />
          ) : (
            <EditTax tax={open} onSaved={() => setOpen(null)} />
          )}
        </Dialog>
      )}
    </Section>
  );
}

function RateFields({ from, kind }: { from: string; kind?: string }) {
  return (
    <>
      <RadioGroup
        label="Kind of tax"
        name="kind"
        defaultValue={kind ?? 'gst'}
        options={[
          ['gst', 'GST'],
          ['vat', 'VAT, for alcohol'],
        ]}
      />
      <div className="grid grid-cols-2 gap-4">
        <Field label="Total rate in %" name="rate_bps" inputMode="decimal" autoComplete="off" />
        <Field label="Valid from" name="effective_from" type="date" defaultValue={from} />
      </div>
    </>
  );
}
const readRate = ({ kind, rate_bps, effective_from }: Record<string, string>) => ({
  kind,
  rate_bps: readPercent(rate_bps),
  effective_from,
});

function NewTax({ onSaved }: { onSaved: () => void }) {
  const refresh = useRefresh('tax-groups');
  return (
    <Form
      submit="Add tax"
      onSubmit={async (values) => {
        await api.post('/tax-groups', { name: values.name, hsn_sac: values.hsn_sac, rate: readRate(values) });
        await refresh();
        onSaved();
      }}
    >
      <Field label="Name" name="name" placeholder="Food and drinks" maxLength={60} autoComplete="off" autoFocus />
      <RateFields from={inIndia()} />
      <Field
        label="SAC or HSN code"
        name="hsn_sac"
        inputMode="numeric"
        maxLength={8}
        hint="Printed on tax invoices. Can be added later."
      />
    </Form>
  );
}

function EditTax({ tax, onSaved }: { tax: TaxGroup; onSaved: () => void }) {
  const refresh = useRefresh('tax-groups');
  const other = useAction();
  const latest = tax.planned ?? tax.current;
  const then = async (work: Promise<unknown>) => {
    await work;
    await refresh();
    onSaved();
  };
  return (
    <div className="grid gap-6">
      <Form submit="Save" onSubmit={({ name, hsn_sac }) => then(api.patch(`/tax-groups/${tax.id}`, { name, hsn_sac }))}>
        <Field label="Name" name="name" defaultValue={tax.name} maxLength={60} autoComplete="off" />
        <Field
          label="SAC or HSN code"
          name="hsn_sac"
          inputMode="numeric"
          maxLength={8}
          defaultValue={tax.hsn_sac ?? ''}
        />
      </Form>
      {!tax.planned && (
        <section className="grid gap-3 border-t border-line pt-4">
          <h3 className="font-semibold">{tax.current ? 'Plan a new rate' : 'Enter the rate'}</h3>
          <Form
            submit={tax.current ? 'Plan this rate' : 'Save rate'}
            onSubmit={(values) => then(api.post(`/tax-groups/${tax.id}/rates`, readRate(values)))}
          >
            <RateFields from={inIndia(tax.current ? 1 : 0)} kind={tax.current?.kind} />
          </Form>
        </section>
      )}
      <div className="grid justify-items-start gap-3 border-t border-line pt-4 empty:hidden">
        {other.error}
        {latest && tax.can_withdraw && (
          <Button
            look="danger"
            disabled={other.busy}
            onClick={() => other.run(() => then(api.delete(`/tax-groups/${tax.id}/latest-rate`)))}
          >
            Withdraw {latest.kind.toUpperCase()} {percent(latest.rate_bps)} from {formatDate(latest.effective_from)}
          </Button>
        )}
        {!tax.is_default && (
          <Button
            look="plain"
            disabled={other.busy}
            onClick={() => other.run(() => then(api.patch(`/tax-groups/${tax.id}`, { is_default: true })))}
          >
            Use {tax.name} for every dish without its own tax
          </Button>
        )}
      </div>
    </div>
  );
}

function MenuPrices() {
  const { restaurant } = useMe();
  const refresh = useRefresh('me');
  const { mark, note } = useSaved();
  return (
    <Section title="Menu prices" intro="What the prices on your printed menu mean.">
      <Form
        key={String(restaurant.prices_include_tax)}
        submit="Save"
        onSubmit={async ({ included }) => {
          await api.patch('/restaurant', { prices_include_tax: included === 'yes' });
          mark();
          await refresh();
        }}
      >
        <RadioGroup
          label="Tax is"
          name="included"
          defaultValue={restaurant.prices_include_tax ? 'yes' : 'no'}
          options={[
            ['no', 'added on the bill'],
            ['yes', 'already in the price'],
          ]}
        />
      </Form>
      {note}
    </Section>
  );
}

function Gst() {
  const query = useQuery({
    queryKey: ['tax-registrations'],
    queryFn: () => api.get<{ tax_registrations: TaxRegistration[] }>('/tax-registrations'),
  });
  const registration = query.data?.tax_registrations[0];
  return (
    <Section title="GST" intro="Decides which document your guests receive. Ask your accountant if you are unsure.">
      {registration ? (
        <GstForm key={JSON.stringify(registration)} registration={registration} />
      ) : (
        <Loading query={query} />
      )}
    </Section>
  );
}

function GstForm({ registration }: { registration: TaxRegistration }) {
  const client = useQueryClient();
  const { mark, note } = useSaved();
  const [scheme, setScheme] = useState(registration.scheme);
  return (
    <Form
      submit="Save GST details"
      secondary={note}
      onSubmit={async (values) => {
        await api.put(`/tax-registrations/${registration.id}`, { gstin: null, ...values });
        mark();
        await client.invalidateQueries({ queryKey: ['tax-registrations'] });
      }}
    >
      <Select
        label="Registration"
        name="scheme"
        value={scheme}
        onChange={(event) => setScheme(event.target.value as TaxRegistration['scheme'])}
        hint={
          {
            regular: 'Bills are tax invoices and show GST.',
            composition: 'Bills are bills of supply. No GST is charged to guests.',
            unregistered: 'Bills are simple receipts. No GST is charged to guests.',
          }[scheme]
        }
      >
        <option value="unregistered">Not registered</option>
        <option value="regular">Regular</option>
        <option value="composition">Composition scheme</option>
      </Select>
      {scheme !== 'unregistered' && (
        <Field
          label="GSTIN"
          name="gstin"
          defaultValue={registration.gstin ?? ''}
          autoCapitalize="characters"
          autoComplete="off"
          maxLength={15}
        />
      )}
      <Field label="Legal name" name="legal_name" defaultValue={registration.legal_name} />
      <Select label="State" name="state_code" defaultValue={registration.state_code}>
        {Object.entries(STATES).map(([code, name]) => (
          <option key={code} value={code}>
            {name}
          </option>
        ))}
      </Select>
    </Form>
  );
}
