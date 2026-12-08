import type { Branch, Device, TaxRegistration } from '@pos/contracts';
import { STATES } from '@pos/contracts';
import { api, Button, Dialog, Field, Form, formatDate, Notice, Section, Select, TwoStepSetup } from '@pos/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useCan, useMe } from './session.ts';
import { Loading, PageTitle } from './shell.tsx';

export function SettingsPage() {
  const can = useCan();
  const me = useMe();
  return (
    <>
      <PageTitle title="Settings" />
      {can('settings.manage') && (
        <>
          <Business />
          <Gst />
          <Devices />
        </>
      )}
      <OwnPin />
      {me.email && <TwoStep email={me.email} />}
      {can('subscription.manage') && <Plan />}
    </>
  );
}

function useSaved() {
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 4000);
    return () => clearTimeout(timer);
  }, [saved]);
  return { mark: () => setSaved(true), note: saved ? <span role="status">Saved</span> : null };
}

function Business() {
  const me = useMe();
  const client = useQueryClient();
  const { mark, note } = useSaved();
  const branch = me.branches[0];
  if (!branch) return null;
  return (
    <Section title="Business" intro="Printed on every bill.">
      <Form
        submit="Save business details"
        secondary={note}
        onSubmit={async (values) => {
          const { name, ...rest } = values;
          if (name !== me.restaurant.name) await api.patch('/restaurant', { name });
          // Only what was edited here, so that a colleague's change elsewhere stays.
          const edited = Object.entries(rest).filter(([key, value]) => value !== (branch[key as keyof Branch] ?? ''));
          if (edited.length) await api.patch(`/branches/${branch.id}`, Object.fromEntries(edited));
          mark();
          await client.invalidateQueries({ queryKey: ['me'] });
        }}
      >
        <Field label="Restaurant name" name="name" defaultValue={me.restaurant.name} />
        <Field label="Address" name="address" defaultValue={branch.address ?? ''} autoComplete="street-address" />
        <Field label="Phone" name="phone" type="tel" defaultValue={branch.phone ?? ''} />
        <Field
          label="FSSAI licence number"
          name="fssai_number"
          inputMode="numeric"
          maxLength={14}
          defaultValue={branch.fssai_number ?? ''}
          hint="14 digits"
        />
        <Field
          label="UPI ID for payments"
          name="upi_vpa"
          defaultValue={branch.upi_vpa ?? ''}
          autoComplete="off"
          hint="Like name@bank. Guests pay straight into your account."
        />
        <Field
          label="Business day starts at"
          name="business_day_start"
          type="time"
          defaultValue={branch.business_day_start}
          hint="Sales after midnight, before this time, count for the evening before."
        />
      </Form>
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

const KINDS: Record<string, string> = { pos: 'Till', waiter: 'Waiter phone', kds: 'Kitchen screen' };

function Devices() {
  const me = useMe();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['devices'],
    queryFn: () => api.get<{ devices: Device[] }>('/devices'),
    refetchInterval: 30_000,
  });
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Device | null>(null);
  const max = Number(me.subscription.entitlements.max_devices ?? 0);

  return (
    <Section title="Devices" intro="Staff sign in with a PIN, but only on devices listed here.">
      {query.data ? (
        <>
          {query.data.devices.length > 0 && (
            <ul className="divide-y divide-line border-y border-line bg-white">
              {query.data.devices.map((device) => (
                <li key={device.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
                  <span>
                    <span className="font-semibold">{device.name}</span>
                    <span className="block text-sm text-quiet">
                      {KINDS[device.kind] ?? device.kind}, {lastSeen(device.last_seen_at)}
                    </span>
                  </span>
                  <Button look="plain" aria-label={`Remove ${device.name}`} onClick={() => setRemoving(device)}>
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-center gap-4">
            <Button disabled={query.data.devices.length >= max} onClick={() => setAdding(true)}>
              Add device
            </Button>
            <span className="text-sm text-quiet">
              {query.data.devices.length} of {max} used
            </span>
          </div>
        </>
      ) : (
        <Loading query={query} />
      )}
      {adding && (
        <Dialog title="Add device" onClose={() => setAdding(false)}>
          <NewDevice devices={query.data?.devices ?? []} />
        </Dialog>
      )}
      {removing && (
        <Dialog title={`Remove ${removing.name}`} onClose={() => setRemoving(null)}>
          <Form
            look="danger"
            submit={`Remove ${removing.name}`}
            onSubmit={async () => {
              await api.delete(`/devices/${removing.id}`);
              setRemoving(null);
              await client.invalidateQueries({ queryKey: ['devices'] });
            }}
          >
            <p>Everyone signed in on it is signed out at once. To use it again, add it with a new code.</p>
          </Form>
        </Dialog>
      )}
    </Section>
  );
}

function lastSeen(at: string | null) {
  if (!at) return 'never connected';
  const minutes = Math.floor((Date.now() - Date.parse(at)) / 60_000);
  if (minutes < 1) return 'connected';
  if (minutes < 60) return `last seen ${minutes} min ago`;
  if (minutes < 1440) return `last seen ${Math.floor(minutes / 60)} h ago`;
  return `last seen ${formatDate(at)}`;
}

function NewDevice({ devices }: { devices: Device[] }) {
  const me = useMe();
  const [made, setMade] = useState<{ code: string; name: string; known: string[] } | null>(null);
  const connected = made && devices.find((d) => d.name === made.name && !made.known.includes(d.id));

  if (connected) return <Notice>{connected.name} is connected.</Notice>;
  if (made) {
    return (
      <div className="grid gap-4">
        <p>
          On the new device, open <strong>{location.host}</strong> and choose "Connect this device with a code".
        </p>
        <p className="rounded-base bg-brand-soft py-6 text-center text-4xl font-semibold tracking-widest">
          {made.code}
        </p>
        <p className="text-sm text-quiet">
          Works once, for 10 minutes. This window tells you when the device is connected.
        </p>
      </div>
    );
  }
  return (
    <Form
      submit="Get code"
      onSubmit={async ({ name = '', kind }) => {
        const { code } = await api.post<{ code: string }>('/devices/enrolment-codes', {
          name,
          kind,
          branch_id: me.branches[0]?.id,
        });
        setMade({ code, name: name.trim(), known: devices.map((d) => d.id) });
      }}
    >
      <Field label="Name" name="name" placeholder="Counter" autoComplete="off" autoFocus />
      <Select label="Used as" name="kind">
        {Object.entries(KINDS).map(([kind, label]) => (
          <option key={kind} value={kind}>
            {label}
          </option>
        ))}
      </Select>
    </Form>
  );
}

function OwnPin() {
  const me = useMe();
  const { mark, note } = useSaved();
  const [round, setRound] = useState(0);
  return (
    <Section title="Your PIN" intro="For signing in on the restaurant's devices.">
      <Form
        key={round}
        submit="Save PIN"
        onSubmit={async ({ pin }) => {
          await api.put(`/staff/${me.staff.id}/pin`, { pin });
          mark();
          setRound(round + 1);
        }}
      >
        <Field
          label="New PIN"
          name="pin"
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={6}
          hint="4 to 6 digits"
        />
      </Form>
      {note}
    </Section>
  );
}

function TwoStep({ email }: { email: string }) {
  const [state, setState] = useState<'idle' | 'setup' | 'remove' | 'on' | 'off'>('idle');
  return (
    <Section title="Two-step login" intro="Asks for a code from an app on your phone as well as the password.">
      {state === 'on' && <Notice>Two-step login is on.</Notice>}
      {state === 'off' && <Notice>Two-step login is off.</Notice>}
      <Button look="plain" className="justify-self-start" onClick={() => setState('setup')}>
        Turn on or off
      </Button>
      {state === 'setup' && (
        <Dialog title="Two-step login" onClose={() => setState('idle')}>
          <TwoStepSetup email={email} onDone={() => setState('on')} onAlreadyOn={() => setState('remove')} />
        </Dialog>
      )}
      {state === 'remove' && (
        <Dialog title="Turn off two-step login" onClose={() => setState('idle')}>
          <Form
            look="danger"
            submit="Turn off"
            onSubmit={async ({ password, totp }) => {
              await api.post('/auth/mfa/disable', { email, password, totp });
              setState('off');
            }}
          >
            <p>Two-step login is on for your account.</p>
            <Field label="Your password" name="password" type="password" autoComplete="current-password" />
            <Field label="6 digits from the app" name="totp" inputMode="numeric" maxLength={6} />
          </Form>
        </Dialog>
      )}
    </Section>
  );
}

function Plan() {
  const { subscription } = useMe();
  return (
    <Section title="Plan">
      <p>
        <strong>{subscription.plan_name}</strong>,{' '}
        {
          {
            trialing: `free trial until ${formatDate(subscription.current_period_end)}`,
            active: `paid until ${formatDate(subscription.current_period_end)}`,
            past_due: 'payment is overdue',
            restricted: 'paid features are off until you renew',
            cancelled: 'cancelled',
          }[subscription.status]
        }
        .
      </p>
      <p className="text-quiet">To change your plan or pay, contact us. We update it the same day.</p>
    </Section>
  );
}
