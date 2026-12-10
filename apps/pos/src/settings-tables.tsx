import type { Floor, FloorTable } from '@pos/contracts';
import { api, Button, Dialog, Field, Form, RequestError, Section, Select, useAction } from '@pos/ui';
import { useState } from 'react';
import { useBranchId, useFloor, useRefresh } from './data.ts';
import { SettingsTabs } from './settings-tabs.tsx';
import { Loading, PageTitle } from './shell.tsx';

type Area = Floor['areas'][number];
type Open = { kind: 'tables' } | { kind: 'area'; area?: Area } | { kind: 'table'; table: FloorTable } | null;

export function TableSettings() {
  const query = useFloor();
  const [open, setOpen] = useState<Open>(null);
  const close = () => setOpen(null);
  return (
    <>
      <PageTitle title="Settings" />
      <SettingsTabs />
      {query.data ? (
        <>
          <Section title="Tables" intro="Use the numbers your staff already use.">
            {query.data.tables.length > 0 && (
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] gap-2">
                {query.data.tables.map((table) => (
                  <li key={table.id}>
                    <Button
                      look="plain"
                      className="relative flex w-full items-center justify-between"
                      onClick={() => setOpen({ kind: 'table', table })}
                    >
                      <span className="sr-only">
                        Edit table {table.label}, {table.seats} seats
                      </span>
                      <span aria-hidden="true" className="contents">
                        {table.label} <span className="font-normal text-quiet">{table.seats} seats</span>
                      </span>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <Button className="justify-self-start" onClick={() => setOpen({ kind: 'tables' })}>
              Add tables
            </Button>
          </Section>
          <Section title="Areas" intro="Only needed if you have more than one, like ground floor and terrace.">
            {query.data.areas.length > 0 && (
              <ul className="flex flex-wrap gap-2">
                {query.data.areas.map((area) => (
                  <li key={area.id}>
                    <Button
                      look="plain"
                      aria-label={`Edit ${area.name}`}
                      onClick={() => setOpen({ kind: 'area', area })}
                    >
                      {area.name}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <Button look="plain" className="justify-self-start" onClick={() => setOpen({ kind: 'area' })}>
              Add area
            </Button>
          </Section>
        </>
      ) : (
        <Loading query={query} />
      )}
      {open?.kind === 'tables' && (
        <Dialog title="Add tables" onClose={close}>
          <NewTables areas={query.data?.areas ?? []} onSaved={close} />
        </Dialog>
      )}
      {open?.kind === 'area' && (
        <Dialog title={open.area?.name ?? 'Add area'} onClose={close}>
          <AreaForm area={open.area} onSaved={close} />
        </Dialog>
      )}
      {open?.kind === 'table' && (
        <Dialog title={`Table ${open.table.label}`} onClose={close}>
          <TableForm table={open.table} areas={query.data?.areas ?? []} onSaved={close} />
        </Dialog>
      )}
    </>
  );
}

const AreaSelect = ({ areas, value }: { areas: Area[]; value?: string | null }) => (
  <Select label="Area" name="area_id" defaultValue={value ?? ''}>
    <option value="">No area</option>
    {areas.map((a) => (
      <option key={a.id} value={a.id}>
        {a.name}
      </option>
    ))}
  </Select>
);

/** '1-12, 14, T1-T4' → every single name. */
export function readLabels(text: string): string[] {
  return text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .flatMap((part) => {
      const range = part.match(/^([^\d\s]*)(\d{1,4})\s*[-–]\s*\1(\d{1,4})$/);
      if (!range) return [part];
      const [, prefix = '', first, last] = range;
      const from = Number(first);
      const length = Number(last) - from + 1;
      if (length < 1 || length > 100) {
        throw new RequestError(400, 'INVALID_INPUT', `"${part}" is not a range of up to 100 tables.`);
      }
      return Array.from({ length }, (_, i) => `${prefix}${from + i}`);
    });
}

function NewTables({ areas, onSaved }: { areas: Area[]; onSaved: () => void }) {
  const branchId = useBranchId();
  const refresh = useRefresh('floor');
  return (
    <Form
      submit="Add tables"
      onSubmit={async ({ labels = '', seats, area_id }) => {
        await api.post('/tables', {
          branch_id: branchId,
          labels: readLabels(labels),
          seats: Number(seats) || null,
          area_id: area_id || null,
        });
        await refresh();
        onSaved();
      }}
    >
      <Field
        label="Table numbers"
        name="labels"
        placeholder="1-12, 14, T1-T4"
        autoComplete="off"
        hint="A range like 1-12, or names separated by commas"
        autoFocus
      />
      <Field
        label="Seats at each"
        name="seats"
        inputMode="numeric"
        defaultValue={4}
        hint="You can change single tables later"
      />
      {areas.length > 0 && <AreaSelect areas={areas} />}
    </Form>
  );
}

function TableForm({ table, areas, onSaved }: { table: FloorTable; areas: Area[]; onSaved: () => void }) {
  const refresh = useRefresh('floor');
  const removal = useAction();
  return (
    <div className="grid gap-6">
      <Form
        submit="Save"
        onSubmit={async ({ label, seats, area_id }) => {
          await api.patch(`/tables/${table.id}`, {
            label,
            seats: Number(seats) || null,
            ...(area_id === undefined ? {} : { area_id: area_id || null }),
          });
          await refresh();
          onSaved();
        }}
      >
        <Field label="Number or name" name="label" defaultValue={table.label} maxLength={12} autoComplete="off" />
        <Field label="Seats" name="seats" inputMode="numeric" defaultValue={table.seats} />
        {areas.length > 0 && <AreaSelect areas={areas} value={table.area_id} />}
      </Form>
      <div className="grid justify-items-start gap-3 border-t border-line pt-4">
        {removal.error}
        <Button
          look="danger"
          disabled={removal.busy}
          onClick={() =>
            removal.run(async () => {
              await api.delete(`/tables/${table.id}`);
              await refresh();
              onSaved();
            })
          }
        >
          Remove table {table.label}
        </Button>
      </div>
    </div>
  );
}

function AreaForm({ area, onSaved }: { area?: Area; onSaved: () => void }) {
  const branchId = useBranchId();
  const refresh = useRefresh('floor');
  const removal = useAction();
  return (
    <div className="grid gap-6">
      <Form
        submit={area ? 'Save' : 'Add area'}
        onSubmit={async ({ name }) => {
          if (area) await api.patch(`/areas/${area.id}`, { name });
          else await api.post('/areas', { name, branch_id: branchId });
          await refresh();
          onSaved();
        }}
      >
        <Field label="Name" name="name" placeholder="Terrace" defaultValue={area?.name} maxLength={40} autoFocus />
      </Form>
      {area && (
        <div className="grid justify-items-start gap-3 border-t border-line pt-4">
          <p className="text-sm text-quiet">Its tables stay, without an area.</p>
          {removal.error}
          <Button
            look="danger"
            disabled={removal.busy}
            onClick={() =>
              removal.run(async () => {
                await api.delete(`/areas/${area.id}`);
                await refresh();
                onSaved();
              })
            }
          >
            Remove area {area.name}
          </Button>
        </div>
      )}
    </div>
  );
}
