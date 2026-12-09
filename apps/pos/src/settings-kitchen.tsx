import type { Station } from '@pos/contracts';
import { api, Button, Dialog, Field, Form, Section, useAction } from '@pos/ui';
import { useState } from 'react';
import { useBranchId, useKitchen, useRefresh, useStations } from './data.ts';
import { SettingsTabs } from './settings-tabs.tsx';
import { Loading, PageTitle } from './shell.tsx';

export function KitchenSettings() {
  const query = useStations();
  const [open, setOpen] = useState<'new' | Station | null>(null);
  return (
    <>
      <PageTitle title="Settings" />
      <SettingsTabs />
      <Section
        title="Kitchen stations"
        intro="Each station gets its own list of dishes to cook. One is enough for a small kitchen."
      >
        {query.data ? (
          <>
            <ul className="divide-y divide-line border-y border-line bg-white">
              {query.data.map((station) => (
                <li key={station.id} className="flex items-center justify-between gap-4 px-4 py-2">
                  <span>
                    <span className="font-semibold">{station.name}</span>
                    <span className="block text-sm text-quiet">
                      Late after {station.late_after_minutes} minutes
                      {station.is_default && '. Gets every dish without a station of its own.'}
                    </span>
                  </span>
                  <Button look="plain" aria-label={`Edit ${station.name}`} onClick={() => setOpen(station)}>
                    Edit
                  </Button>
                </li>
              ))}
            </ul>
            <Button className="justify-self-start" onClick={() => setOpen('new')}>
              Add station
            </Button>
            {query.data.length > 1 && (
              <p className="text-sm text-quiet">
                To send dishes to a station, open a category under Menu and choose where it is cooked.
              </p>
            )}
          </>
        ) : (
          <Loading query={query} />
        )}
      </Section>
      <KitchenScreen />
      {open && (
        <Dialog title={open === 'new' ? 'Add station' : open.name} onClose={() => setOpen(null)}>
          <StationForm station={open === 'new' ? undefined : open} onSaved={() => setOpen(null)} />
        </Dialog>
      )}
    </>
  );
}

function StationForm({ station, onSaved }: { station?: Station; onSaved: () => void }) {
  const branchId = useBranchId();
  const refresh = useRefresh('stations', 'menu');
  const other = useAction();
  const patch = (body: object) =>
    other.run(async () => {
      await api.patch(`/kitchen/stations/${station?.id}`, body);
      await refresh();
      onSaved();
    });
  return (
    <div className="grid gap-6">
      <Form
        submit={station ? 'Save' : 'Add station'}
        onSubmit={async ({ name, late_after_minutes }) => {
          const body = { name, late_after_minutes: Number(late_after_minutes) || null };
          if (station) await api.patch(`/kitchen/stations/${station.id}`, body);
          else await api.post('/kitchen/stations', { ...body, branch_id: branchId });
          await refresh();
          onSaved();
        }}
      >
        <Field label="Name" name="name" placeholder="Tandoor" defaultValue={station?.name} maxLength={40} autoFocus />
        <Field
          label="Late after how many minutes"
          name="late_after_minutes"
          inputMode="numeric"
          defaultValue={station?.late_after_minutes ?? 15}
        />
      </Form>
      {station && !station.is_default && (
        <div className="grid justify-items-start gap-3 border-t border-line pt-4">
          {other.error}
          <Button look="plain" disabled={other.busy} onClick={() => patch({ is_default: true })}>
            Make {station.name} the default station
          </Button>
          <Button look="danger" disabled={other.busy} onClick={() => patch({ is_active: false })}>
            Remove {station.name}
          </Button>
          <p className="text-sm text-quiet">Its dishes go to the default station.</p>
        </div>
      )}
    </div>
  );
}

/** How many taps a ticket takes. Small kitchens skip "started". */
function KitchenScreen() {
  const branchId = useBranchId();
  const board = useKitchen();
  const refresh = useRefresh('kitchen');
  const { run, busy, error } = useAction();
  return (
    <Section
      title="Kitchen screen"
      intro="Open this app on a tablet in the kitchen, signed in as kitchen staff. New tickets appear there and ring."
    >
      {board.data ? (
        <label className="flex min-h-12 items-start gap-3">
          <input
            type="checkbox"
            checked={board.data.one_tap}
            disabled={busy}
            onChange={(event) => {
              const one_tap = event.target.checked;
              void run(async () => {
                await api.put(`/branches/${branchId}/kitchen`, { one_tap });
                await refresh();
              });
            }}
            className="mt-1 size-5 accent-brand"
          />
          <span>
            One tap per ticket
            <span className="block text-sm text-quiet">
              Tickets go straight to Ready, without Start. For kitchens that cook each order as it comes.
            </span>
          </span>
        </label>
      ) : (
        <Loading query={board} />
      )}
      {error}
    </Section>
  );
}
