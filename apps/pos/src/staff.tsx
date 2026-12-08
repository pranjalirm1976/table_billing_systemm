import type { Branch, Role, StaffMember } from '@pos/contracts';
import { api, Button, Dialog, Field, Form, Notice, Select } from '@pos/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useMe } from './session.ts';
import { Loading, PageTitle } from './shell.tsx';

export function StaffPage() {
  const me = useMe();
  const client = useQueryClient();
  const staff = useQuery({ queryKey: ['staff'], queryFn: () => api.get<{ staff: StaffMember[] }>('/staff') });
  const roles = useQuery({ queryKey: ['roles'], queryFn: () => api.get<{ roles: Role[] }>('/roles') });
  const [open, setOpen] = useState<'new' | StaffMember | null>(null);

  const saved = () => {
    setOpen(null);
    void client.invalidateQueries({ queryKey: ['staff'] });
  };

  if (!staff.data || !roles.data) return <Loading query={staff.error ? staff : roles} />;
  const assignable = roles.data.roles.filter((r) => r.can_assign);

  return (
    <>
      <PageTitle title="Staff" action={<Button onClick={() => setOpen('new')}>Add person</Button>} />
      <ul className="divide-y divide-line border-y border-line bg-white">
        {staff.data.staff.map((person) => {
          const editable = assignable.some((r) => r.id === person.role_id);
          return (
            <li
              key={person.id}
              className={`flex flex-wrap items-center gap-x-6 gap-y-1 px-4 py-3 ${person.status === 'disabled' ? 'text-quiet' : ''}`}
            >
              <span className="min-w-40 flex-1 font-semibold">
                {person.display_name}
                {person.id === me.staff.id && <span className="font-normal text-quiet"> (you)</span>}
              </span>
              <span className="w-32">{person.role_name}</span>
              <span className="min-w-40 flex-1 text-sm text-quiet">{describeAccess(person)}</span>
              {editable ? (
                <Button look="plain" aria-label={`Edit ${person.display_name}`} onClick={() => setOpen(person)}>
                  Edit
                </Button>
              ) : (
                <span className="min-h-12" />
              )}
            </li>
          );
        })}
      </ul>
      {open === 'new' && (
        <Dialog title="Add person" onClose={() => setOpen(null)}>
          <NewPerson roles={assignable} branches={me.branches} onSaved={saved} />
        </Dialog>
      )}
      {open && open !== 'new' && (
        <Dialog title={open.display_name} onClose={() => setOpen(null)}>
          <EditPerson person={open} roles={assignable} isMe={open.id === me.staff.id} onSaved={saved} />
        </Dialog>
      )}
    </>
  );
}

function describeAccess(person: StaffMember) {
  if (person.status === 'disabled') return 'No access';
  if (person.status === 'invited') return `Invited: ${person.email}`;
  return [person.email, person.has_pin && 'PIN'].filter(Boolean).join(', ');
}

function RoleSelect({ roles, value }: { roles: Role[]; value?: string }) {
  return (
    <Select label="Role" name="role_id" defaultValue={value ?? roles.find((r) => r.key === 'waiter')?.id}>
      {roles.map((r) => (
        <option key={r.id} value={r.id}>
          {r.name}
        </option>
      ))}
    </Select>
  );
}

function NewPerson({ roles, branches, onSaved }: { roles: Role[]; branches: Branch[]; onSaved: () => void }) {
  const [way, setWay] = useState<'pin' | 'email'>('pin');
  const [invited, setInvited] = useState('');

  if (invited) {
    return (
      <div className="grid gap-4">
        <Notice>
          Ask them to open {location.origin}, choose "Create an account", then "I was invited to a restaurant", and use{' '}
          {invited}.
        </Notice>
        <Button onClick={onSaved}>Done</Button>
      </div>
    );
  }
  return (
    <Form
      submit={way === 'pin' ? 'Add person' : 'Invite'}
      onSubmit={async (values) => {
        await api.post('/staff', {
          display_name: values.display_name,
          role_id: values.role_id,
          branch_ids: branches.map((b) => b.id),
          ...(way === 'pin' ? { pin: values.pin } : { email: values.email }),
        });
        if (way === 'pin') onSaved();
        else setInvited(values.email ?? '');
      }}
    >
      <Field label="Name" name="display_name" autoComplete="off" autoFocus />
      <RoleSelect roles={roles} />
      <fieldset className="grid gap-2">
        <legend className="mb-1 font-medium">Signs in with</legend>
        {(['pin', 'email'] as const).map((option) => (
          <label key={option} className="flex min-h-12 items-center gap-3 rounded-base border border-line px-3">
            <input
              type="radio"
              name="way"
              checked={way === option}
              onChange={() => setWay(option)}
              className="size-5 accent-brand"
            />
            {option === 'pin' ? 'A PIN, on a device of the restaurant' : 'An email address, on their own device'}
          </label>
        ))}
      </fieldset>
      {way === 'pin' ? (
        <Field label="PIN" name="pin" inputMode="numeric" autoComplete="off" maxLength={6} hint="4 to 6 digits" />
      ) : (
        <Field label="Email" name="email" type="email" autoComplete="off" />
      )}
    </Form>
  );
}

function EditPerson({
  person,
  roles,
  isMe,
  onSaved,
}: {
  person: StaffMember;
  roles: Role[];
  isMe: boolean;
  onSaved: () => void;
}) {
  return (
    <div className="grid gap-6">
      <Form
        submit="Save"
        onSubmit={async (values) => {
          await api.patch(`/staff/${person.id}`, {
            display_name: values.display_name,
            ...(values.role_id && values.role_id !== person.role_id ? { role_id: values.role_id } : {}),
          });
          onSaved();
        }}
      >
        <Field label="Name" name="display_name" defaultValue={person.display_name} autoComplete="off" />
        {!isMe && <RoleSelect roles={roles} value={person.role_id} />}
      </Form>
      {person.status === 'active' && (
        <div className="border-t border-line pt-4">
          <Form
            submit={person.has_pin ? 'Change PIN' : 'Set PIN'}
            onSubmit={async ({ pin }) => {
              await api.put(`/staff/${person.id}/pin`, { pin });
              onSaved();
            }}
          >
            <Field
              label="New PIN"
              name="pin"
              inputMode="numeric"
              autoComplete="off"
              maxLength={6}
              hint="4 to 6 digits"
            />
          </Form>
        </div>
      )}
      {!isMe && (
        <div className="border-t border-line pt-4">
          <AccessSwitch person={person} onSaved={onSaved} />
        </div>
      )}
    </div>
  );
}

function AccessSwitch({ person, onSaved }: { person: StaffMember; onSaved: () => void }) {
  const remove = person.status !== 'disabled';
  return (
    <Form
      look={remove ? 'danger' : 'primary'}
      submit={remove ? `Remove access for ${person.display_name}` : `Give ${person.display_name} access again`}
      onSubmit={async () => {
        await api.patch(`/staff/${person.id}`, { status: remove ? 'disabled' : 'active' });
        onSaved();
      }}
    >
      {remove && (
        <p className="text-sm text-quiet">
          They are signed out everywhere at once. Their past work stays in the records.
        </p>
      )}
    </Form>
  );
}
