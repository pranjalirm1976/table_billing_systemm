// Printer settings, the print agent, and the warning when a slip did not print.
import type { PrintAgent, Printer, Station } from '@pos/contracts';
import { api, apiUrl, Button, Dialog, Field, Form, formatClock, Notice, Section, Select, useAction } from '@pos/ui';
import { useState } from 'react';
import { useBranchId, usePrinters, useRefresh, useStations } from './data.ts';
import { useNow } from './now.ts';
import { useCan } from './session.ts';
import { SettingsTabs } from './settings-tabs.tsx';
import { Loading, PageTitle } from './shell.tsx';

/** The agent asks for work at least every 30 seconds while it runs. */
const connected = (agent: PrintAgent, now: number) =>
  agent.last_seen_at !== null && now - Date.parse(agent.last_seen_at) < 90_000;

/**
 * Says when kitchen slips did not print, or wait for an agent that is not running, and
 * offers to print them again. Shown to the people who can do something about it.
 */
export function PrintProblems({ dark = false }: { dark?: boolean }) {
  const can = useCan();
  const show = can('kitchen.update') || can('settings.manage') || can('bills.create');
  const query = usePrinters(show);
  const now = useNow();
  const refresh = useRefresh('printers');
  const { run, busy, error } = useAction();
  if (!show || !query.data) return null;
  const { printers, agents } = query.data;
  const failed = printers.filter((p) => p.failed > 0);
  const stuck = printers.some((p) => p.waiting > 0) && !agents.some((a) => connected(a, now));
  if (!failed.length && !stuck) return null;

  const look = dark
    ? 'rounded-base border-2 border-night-late px-4 py-3 text-xl text-night-ink'
    : 'rounded-base bg-late-soft px-4 py-3 text-late';
  const button = dark
    ? 'min-h-16 rounded-base bg-night-ink px-5 text-lg font-semibold text-night disabled:opacity-60'
    : '';
  return (
    <div className="grid gap-2 print:hidden">
      {failed.map((printer) => (
        <div key={printer.id} role="alert" className={`flex flex-wrap items-center justify-between gap-3 ${look}`}>
          <p>
            <strong>
              {printer.failed === 1 ? 'A slip' : `${printer.failed} slips`} did not print on {printer.name}.
            </strong>{' '}
            {printer.last_error}
          </p>
          {dark ? (
            <button
              type="button"
              className={button}
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await api.post(`/printers/${printer.id}/retry`);
                  await refresh();
                })
              }
            >
              Print again
            </button>
          ) : (
            <Button
              look="danger"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await api.post(`/printers/${printer.id}/retry`);
                  await refresh();
                })
              }
            >
              Print again
            </Button>
          )}
        </div>
      ))}
      {stuck && (
        <p role="alert" className={look}>
          <strong>Slips are waiting to print.</strong>{' '}
          {agents.length
            ? 'The print agent is not connected. Check that the computer it runs on is switched on and online.'
            : 'No print agent is set up yet. Add one under Settings, Printers.'}
        </p>
      )}
      {error}
    </div>
  );
}

export function PrinterSettings() {
  const query = usePrinters();
  const stations = useStations();
  const now = useNow();
  const [open, setOpen] = useState<'new' | Printer | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  if (!query.data || !stations.data) {
    return (
      <>
        <PageTitle title="Settings" />
        <SettingsTabs />
        <Loading query={query.data ? stations : query} />
      </>
    );
  }
  const { printers, agents } = query.data;
  const prints = (printer: Printer) =>
    printer.station_id
      ? `Kitchen slips for ${stations.data.find((s) => s.id === printer.station_id)?.name ?? 'a removed station'}`
      : 'Bills';

  return (
    <>
      <PageTitle title="Settings" />
      <SettingsTabs />
      <Section
        title="Print agent"
        intro="A small program on a computer in the restaurant, on the same network as the printers. It collects the slips and sends them to the printers."
      >
        {agents.length > 0 && (
          <ul className="divide-y divide-line border-y border-line bg-white">
            {agents.map((agent) => (
              <li key={agent.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                <span className="font-semibold">{agent.name}</span>
                {connected(agent, now) ? (
                  <span className="flex items-center gap-2 text-brand">
                    <span className="size-2 rounded-full bg-brand" />
                    Connected
                  </span>
                ) : (
                  <span className="text-late">
                    {agent.last_seen_at ? `Not connected since ${formatClock(agent.last_seen_at)}` : 'Never connected'}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        <Button
          look={agents.length ? 'plain' : 'primary'}
          className="justify-self-start"
          onClick={() => setEnrolling(true)}
        >
          {agents.length ? 'Connect another print agent' : 'Connect a print agent'}
        </Button>
        {agents.length > 0 && (
          <p className="text-sm text-quiet">To remove an agent, remove it under Settings, General, Devices.</p>
        )}
      </Section>

      <Section
        title="Printers"
        intro="Printers with a network cable or Wi-Fi that print on 58 or 80 mm rolls. Each station can have its own."
      >
        {printers.length > 0 && (
          <ul className="divide-y divide-line border-y border-line bg-white">
            {printers.map((printer) => (
              <PrinterRow key={printer.id} printer={printer} prints={prints(printer)} onEdit={() => setOpen(printer)} />
            ))}
          </ul>
        )}
        {!printers.length && (
          <p className="text-quiet">
            No printer yet. Without one the kitchen works from its screen alone, which is fine too.
          </p>
        )}
        <Button
          look={printers.length ? 'plain' : 'primary'}
          className="justify-self-start"
          onClick={() => setOpen('new')}
        >
          Add printer
        </Button>
      </Section>

      {enrolling && (
        <Dialog title="Connect a print agent" onClose={() => setEnrolling(false)}>
          <NewAgent agents={agents} />
        </Dialog>
      )}
      {open && (
        <Dialog title={open === 'new' ? 'Add printer' : open.name} onClose={() => setOpen(null)}>
          <PrinterForm
            printer={open === 'new' ? undefined : open}
            stations={stations.data}
            onSaved={() => setOpen(null)}
          />
        </Dialog>
      )}
    </>
  );
}

function PrinterRow({ printer, prints, onEdit }: { printer: Printer; prints: string; onEdit: () => void }) {
  const { run, busy, error } = useAction();
  const refresh = useRefresh('printers');
  const [sent, setSent] = useState(false);
  const state =
    printer.failed > 0
      ? `${printer.failed} did not print: ${printer.last_error ?? 'unknown problem'}`
      : printer.waiting > 0
        ? `${printer.waiting} waiting to print`
        : printer.last_printed_at
          ? `Last printed at ${formatClock(printer.last_printed_at)}`
          : 'Nothing printed yet';
  return (
    <li className="grid gap-2 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span>
          <span className="font-semibold">{printer.name}</span>
          <span className="block text-sm text-quiet">
            {prints}, {printer.address}, {printer.paper_mm} mm
          </span>
          <span className={`block text-sm ${printer.failed ? 'text-late' : 'text-quiet'}`}>{state}</span>
        </span>
        <span className="flex gap-2">
          <Button
            look="plain"
            disabled={busy}
            aria-label={`Test print on ${printer.name}`}
            onClick={() =>
              run(async () => {
                await api.post(`/printers/${printer.id}/test`);
                setSent(true);
                await refresh();
              })
            }
          >
            Test print
          </Button>
          <Button look="plain" aria-label={`Edit ${printer.name}`} onClick={onEdit}>
            Edit
          </Button>
        </span>
      </div>
      {sent && (
        <p role="status" className="text-sm text-quiet">
          Test page sent. If nothing comes out within a minute, check the address and that the print agent is connected.
        </p>
      )}
      {error}
    </li>
  );
}

function PrinterForm({ printer, stations, onSaved }: { printer?: Printer; stations: Station[]; onSaved: () => void }) {
  const branchId = useBranchId();
  const refresh = useRefresh('printers');
  const remove = useAction();
  return (
    <div className="grid gap-6">
      <Form
        submit={printer ? 'Save' : 'Add printer'}
        onSubmit={async ({ name, address, paper_mm, station_id }) => {
          const body = { name, address, paper_mm: Number(paper_mm), station_id: station_id || null };
          if (printer) await api.patch(`/printers/${printer.id}`, body);
          else await api.post('/printers', { ...body, branch_id: branchId });
          await refresh();
          onSaved();
        }}
      >
        <Field
          label="Name"
          name="name"
          placeholder="Tandoor printer"
          defaultValue={printer?.name}
          maxLength={60}
          autoFocus
        />
        <Field
          label="Address"
          name="address"
          placeholder="192.168.1.50"
          defaultValue={printer?.address}
          autoComplete="off"
          hint="Most printers print their address when you hold the feed button while switching them on."
        />
        <Select
          label="Prints"
          name="station_id"
          defaultValue={printer ? (printer.station_id ?? '') : (stations[0]?.id ?? '')}
        >
          {stations.map((station) => (
            <option key={station.id} value={station.id}>
              Kitchen slips for {station.name}
            </option>
          ))}
          <option value="">Bills</option>
        </Select>
        <Select label="Paper width" name="paper_mm" defaultValue={String(printer?.paper_mm ?? 80)}>
          <option value="80">80 mm</option>
          <option value="58">58 mm</option>
        </Select>
      </Form>
      {printer && (
        <div className="grid justify-items-start gap-3 border-t border-line pt-4">
          {remove.error}
          <Button
            look="danger"
            disabled={remove.busy}
            onClick={() =>
              remove.run(async () => {
                await api.patch(`/printers/${printer.id}`, { is_active: false });
                await refresh();
                onSaved();
              })
            }
          >
            Remove {printer.name}
          </Button>
          <p className="text-sm text-quiet">Slips still waiting for it are not printed.</p>
        </div>
      )}
    </div>
  );
}

function NewAgent({ agents }: { agents: PrintAgent[] }) {
  const branchId = useBranchId();
  const [made, setMade] = useState<{ code: string; name: string; known: string[] } | null>(null);
  const joined = made && agents.find((a) => a.name === made.name && !made.known.includes(a.id));
  const address = new URL(apiUrl(''), location.href).href.replace(/\/v1\/?$/, '');

  if (joined) return <Notice>{joined.name} is connected.</Notice>;
  if (made) {
    return (
      <div className="grid gap-4">
        <p>On the computer next to the printers, open a command window and type:</p>
        <pre className="overflow-x-auto rounded-base bg-surface p-4 text-sm">
          pos-print-agent enrol {address} {made.code}
          {'\n'}pos-print-agent run
        </pre>
        <p className="text-sm text-quiet">
          The code works once, for 10 minutes. This window tells you when the agent is connected.
        </p>
      </div>
    );
  }
  return (
    <Form
      submit="Get code"
      onSubmit={async ({ name = '' }) => {
        const { code } = await api.post<{ code: string }>('/devices/enrolment-codes', {
          name,
          kind: 'print_agent',
          branch_id: branchId,
        });
        setMade({ code, name: name.trim(), known: agents.map((a) => a.id) });
      }}
    >
      <Field label="Name" name="name" placeholder="Counter computer" autoComplete="off" autoFocus />
    </Form>
  );
}
