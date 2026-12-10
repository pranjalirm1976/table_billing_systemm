// How guests pay by UPI. The restaurant's own UPI ID costs nothing and staff confirm the money;
// a payment gateway confirms it by itself for a fee. docs/architecture/04 §4.7.
import type { PaymentAccount } from '@pos/contracts';
import { api, Button, Field, Form, formatDate, Notice, Section, Select } from '@pos/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useRefresh } from './data.ts';
import { useMe } from './session.ts';
import { SettingsTabs } from './settings-tabs.tsx';
import { Loading, PageTitle } from './shell.tsx';

const NAMES: Record<string, string> = { razorpay: 'Razorpay', fake: 'Test gateway (not real money)' };

type Accounts = { accounts: PaymentAccount[]; providers: string[]; can_connect: boolean };

export function PaymentSettings() {
  const query = useQuery({
    queryKey: ['payment-accounts'],
    queryFn: () => api.get<Accounts>('/payment-accounts'),
  });
  const refresh = useRefresh('payment-accounts', 'payment-gateway');
  const allowed = Boolean(useMe().subscription.entitlements.gateway_payments);
  const [connecting, setConnecting] = useState(false);
  if (!query.data) {
    return (
      <>
        <PageTitle title="Settings" />
        <SettingsTabs />
        <Loading query={query} />
      </>
    );
  }
  const { accounts, providers, can_connect } = query.data;
  const active = accounts.filter((a) => a.is_active);
  return (
    <>
      <PageTitle title="Settings" />
      <SettingsTabs />
      <Section
        title="Your own UPI ID"
        intro="The QR on the till carries the amount, and the money goes straight to your bank. No fee. Staff confirm it arrived on the phone or soundbox."
      >
        <p>Set it under General, “UPI ID for payments”. It is used whenever no gateway is connected below.</p>
      </Section>
      <Section
        title="Payment gateway"
        intro="The gateway makes a QR for each bill and tells the till when the money arrived, so nobody has to check a phone. Gateways charge a fee, often around 2% of each payment."
      >
        {active.map((account) => (
          <div key={account.id} className="grid gap-3 rounded-base border border-line bg-white p-4">
            <p className="font-semibold">
              {NAMES[account.provider] ?? account.provider}, key {account.key_id}
            </p>
            <p className="text-sm text-quiet">Connected {formatDate(account.created_at)}</p>
            <label className="grid gap-1 text-sm">
              Webhook address, to paste into the gateway’s dashboard
              <input
                readOnly
                value={account.webhook_url}
                onFocus={(event) => event.target.select()}
                className="min-h-12 rounded-base border border-line bg-surface px-3 font-mono text-xs"
              />
            </label>
            <Button
              look="plain"
              className="justify-self-start"
              onClick={async () => {
                await api.delete(`/payment-accounts/${account.id}`);
                await refresh();
              }}
            >
              Disconnect
            </Button>
          </div>
        ))}
        {!active.length && !connecting && (
          <div className="grid gap-3">
            <p className="text-quiet">No gateway is connected. UPI payments use your own UPI ID.</p>
            {!allowed ? (
              <Notice tone="wait">A payment gateway is part of the Professional plan. See Settings, Plan.</Notice>
            ) : can_connect && providers.length > 0 ? (
              <Button className="justify-self-start" onClick={() => setConnecting(true)}>
                Connect a gateway
              </Button>
            ) : (
              <Notice tone="wait">
                {can_connect
                  ? 'No gateway can be connected on this server yet.'
                  : 'This server cannot store gateway keys yet. Ask your support team.'}
              </Notice>
            )}
          </div>
        )}
        {connecting && (
          <Form
            submit="Connect"
            secondary={
              <Button look="plain" onClick={() => setConnecting(false)}>
                Cancel
              </Button>
            }
            onSubmit={async (values) => {
              await api.post('/payment-accounts', values);
              await refresh();
              setConnecting(false);
            }}
          >
            <Select label="Gateway" name="provider">
              {providers.map((p) => (
                <option key={p} value={p}>
                  {NAMES[p] ?? p}
                </option>
              ))}
            </Select>
            <Field label="Key id" name="key_id" autoComplete="off" />
            <Field label="Key secret" name="key_secret" type="password" autoComplete="off" />
            <Field label="Webhook secret" name="webhook_secret" type="password" autoComplete="off" />
            <p className="text-sm text-quiet">The secrets are stored encrypted and never shown again.</p>
          </Form>
        )}
      </Section>
    </>
  );
}
