// Everything before someone is signed in.
import type { DeviceHome } from '@pos/contracts';
import { STATES } from '@pos/contracts/values';
import { api, Button, Entrance, Field, Form, type FormValues, Notice, RequestError, Select } from '@pos/ui';
import { useEffect, useState } from 'react';
import { useAlarm } from './alarm.ts';
import { useHeartbeat } from './live.ts';
import { useOutbox } from './outbox.ts';

type Page = 'login' | 'signup' | 'reset' | 'connect';
type Login = { email: string; password: string; totp?: string };

const hasCode = (error: unknown, code: string): error is RequestError =>
  error instanceof RequestError && error.code === code;

export function SignedOut({ onSignedIn, onConnected }: { onSignedIn: () => void; onConnected: () => void }) {
  const [page, setPage] = useState<Page>('login');
  const back = (
    <Button look="link" onClick={() => setPage('login')}>
      Back to login
    </Button>
  );
  if (page === 'signup') return <SignUp onDone={onSignedIn} back={back} />;
  if (page === 'reset') return <ResetPassword back={back} />;
  if (page === 'connect') return <ConnectDevice onDone={onConnected} back={back} />;
  return <LogIn onDone={onSignedIn} go={setPage} />;
}

function LogIn({ onDone, go }: { onDone: () => void; go: (page: Page) => void }) {
  const [needsTotp, setNeedsTotp] = useState(false);
  const [choices, setChoices] = useState<{ id: string; name: string }[]>([]);
  const [unfinished, setUnfinished] = useState<Login | null>(null);

  if (unfinished) {
    return (
      <Entrance title="Your restaurant" intro="Your account is ready. One step is left.">
        <Form
          submit="Create restaurant"
          onSubmit={async (values) => {
            await api.post('/auth/restaurants', { ...unfinished, restaurant: restaurantFrom(values) });
            onDone();
          }}
        >
          <RestaurantFields />
        </Form>
      </Entrance>
    );
  }
  return (
    <Entrance title="Log in">
      <Form
        submit="Log in"
        secondary={
          <Button look="link" onClick={() => go('reset')}>
            Forgot password
          </Button>
        }
        onSubmit={async ({ email = '', password = '', totp, restaurant_id }) => {
          const login = { email, password, totp: totp || undefined };
          try {
            await api.post('/auth/login', { ...login, restaurant_id: restaurant_id || undefined });
            onDone();
          } catch (error) {
            if (hasCode(error, 'TOTP_REQUIRED') && !needsTotp) return setNeedsTotp(true);
            if (hasCode(error, 'NO_RESTAURANT')) return setUnfinished(login);
            if (hasCode(error, 'CHOOSE_RESTAURANT')) {
              return setChoices((error.details as { restaurants: typeof choices }).restaurants);
            }
            throw error;
          }
        }}
      >
        <Field label="Email" name="email" type="email" autoComplete="username" autoFocus />
        <Field label="Password" name="password" type="password" autoComplete="current-password" />
        {needsTotp && (
          <Field
            label="6 digits from your authenticator app"
            name="totp"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            autoFocus
          />
        )}
        {choices.length > 0 && (
          <Select label="Restaurant" name="restaurant_id">
            {choices.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </Select>
        )}
      </Form>
      <div className="grid gap-3 border-t border-line pt-6">
        <Button look="plain" onClick={() => go('signup')}>
          Create an account
        </Button>
        <Button look="plain" onClick={() => go('connect')}>
          Connect this device with a code
        </Button>
      </div>
    </Entrance>
  );
}

function RestaurantFields() {
  return (
    <>
      <Field label="Restaurant name" name="restaurant_name" autoComplete="organization" />
      <Select label="State" name="state_code" defaultValue="">
        <option value="" disabled>
          Choose
        </option>
        {Object.entries(STATES)
          .sort((a, b) => a[1].localeCompare(b[1]))
          .map(([code, name]) => (
            <option key={code} value={code}>
              {name}
            </option>
          ))}
      </Select>
    </>
  );
}

const restaurantFrom = (values: FormValues) => ({ name: values.restaurant_name, state_code: values.state_code });

function SignUp({ onDone, back }: { onDone: () => void; back: React.ReactNode }) {
  const [invited, setInvited] = useState(false);
  const [draft, setDraft] = useState<{ account: FormValues; restaurant?: object } | null>(null);

  if (draft) {
    return (
      <Entrance
        title="Check your email"
        intro={
          <>
            We sent 6 digits to {draft.account.email}. If nothing arrives, you may already have an account: log in, or
            reset the password.
          </>
        }
      >
        <Form
          submit="Confirm"
          secondary={back}
          onSubmit={async ({ code }) => {
            await api.post('/auth/signup/verify', { ...draft.account, restaurant: draft.restaurant, code });
            onDone();
          }}
        >
          <Field label="Code" name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus />
        </Form>
      </Entrance>
    );
  }
  return (
    <Entrance
      title="Create an account"
      intro={invited ? 'Use the email address you were invited with.' : 'Free for 14 days. No card needed.'}
    >
      <Form
        submit="Continue"
        secondary={back}
        onSubmit={async (values) => {
          const restaurant = invited ? undefined : restaurantFrom(values);
          if (restaurant && !(restaurant.name?.trim() && restaurant.state_code)) {
            throw new RequestError(400, 'INVALID_INPUT', 'Enter the restaurant name and choose the state.');
          }
          const account = {
            full_name: values.full_name ?? '',
            email: values.email ?? '',
            password: values.password ?? '',
          };
          await api.post('/auth/signup', account);
          setDraft({ account, restaurant });
        }}
      >
        {!invited && <RestaurantFields />}
        <Field label="Your name" name="full_name" autoComplete="name" />
        <Field label="Email" name="email" type="email" autoComplete="username" />
        <Field
          label="Password"
          name="password"
          type="password"
          autoComplete="new-password"
          hint="At least 10 characters"
        />
      </Form>
      <Button look="link" className="justify-self-start" onClick={() => setInvited(!invited)}>
        {invited ? 'I want to add my own restaurant' : 'I was invited to a restaurant'}
      </Button>
    </Entrance>
  );
}

function ResetPassword({ back }: { back: React.ReactNode }) {
  const [email, setEmail] = useState('');
  const [done, setDone] = useState(false);
  if (done) {
    return (
      <Entrance title="Password changed" intro="Log in with the new password. Other devices were signed out.">
        <div>{back}</div>
      </Entrance>
    );
  }
  if (!email) {
    return (
      <Entrance title="Reset password" intro="We send 6 digits to your email address.">
        <Form
          submit="Send code"
          secondary={back}
          onSubmit={async (values) => {
            await api.post('/auth/password-reset', { email: values.email });
            setEmail(values.email ?? '');
          }}
        >
          <Field label="Email" name="email" type="email" autoComplete="username" autoFocus />
        </Form>
      </Entrance>
    );
  }
  return (
    <Entrance title="Choose a new password" intro={`Enter the 6 digits we sent to ${email}.`}>
      <Form
        submit="Change password"
        secondary={back}
        onSubmit={async ({ code, password, totp }) => {
          await api.post('/auth/password-reset/confirm', { email, code, password, totp: totp || undefined });
          setDone(true);
        }}
      >
        <Field label="Code from the email" name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} />
        <Field
          label="New password"
          name="password"
          type="password"
          autoComplete="new-password"
          hint="At least 10 characters"
        />
        <Field
          label="Authenticator code"
          name="totp"
          inputMode="numeric"
          maxLength={6}
          hint="Only if you use two-step login"
        />
      </Form>
    </Entrance>
  );
}

function ConnectDevice({ onDone, back }: { onDone: () => void; back: React.ReactNode }) {
  return (
    <Entrance title="Connect this device" intro="The owner finds the code under Settings, Devices.">
      <Form
        submit="Connect"
        secondary={back}
        onSubmit={async ({ code }) => {
          await api.post('/devices/enrol', { code });
          onDone();
        }}
      >
        <Field
          label="Code"
          name="code"
          autoComplete="off"
          autoCapitalize="characters"
          maxLength={9}
          className="min-h-16 w-full rounded-base border border-line bg-white px-4 text-center text-3xl uppercase tracking-widest"
          autoFocus
        />
      </Form>
    </Entrance>
  );
}

// ── PIN ─────────────────────────────────────────────────────────────────────

export function PinScreen({ home, onSignedIn }: { home: DeviceHome; onSignedIn: () => void }) {
  const [person, setPerson] = useState<DeviceHome['staff'][number] | null>(null);
  const waiting = useHeartbeat(true, 10);
  const { blocked } = useAlarm(waiting, true);
  const unsent = useOutbox().length;
  return (
    <main className="mx-auto grid min-h-dvh w-full max-w-2xl content-center gap-6 px-5 py-8">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-2xl font-semibold">{home.restaurant_name}</h1>
        <p className="text-quiet">
          {home.branch_name}, {home.device.name}
        </p>
      </header>
      {waiting > 0 && (
        <Notice tone="wait">
          <strong className="text-xl">
            {waiting === 1 ? '1 order or call is' : `${waiting} orders or calls are`} waiting.
          </strong>{' '}
          {blocked && 'Tap anywhere to turn on the sound.'}
        </Notice>
      )}
      {unsent > 0 && (
        <Notice tone="wait">
          {unsent === 1 ? 'An order taken on this device is' : `${unsent} orders taken on this device are`} not sent
          yet. Sign in to send {unsent === 1 ? 'it' : 'them'}.
        </Notice>
      )}
      {person ? (
        <PinPad person={person} onBack={() => setPerson(null)} onSignedIn={onSignedIn} />
      ) : home.staff.length ? (
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {home.staff.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                onClick={() => setPerson(s)}
                className="grid min-h-24 w-full content-center rounded-base border border-line bg-white px-4 text-left hover:border-brand"
              >
                <span className="text-lg font-semibold">{s.display_name}</span>
                <span className="text-sm text-quiet">{s.role_name}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <Notice>Nobody has a PIN for this branch yet. The owner adds people under Staff.</Notice>
      )}
    </main>
  );
}

function PinPad({
  person,
  onBack,
  onSignedIn,
}: {
  person: { id: string; display_name: string };
  onBack: () => void;
  onSignedIn: () => void;
}) {
  const [pin, setPin] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const press = (digit: string) => {
    setMessage('');
    setPin((p) => (p.length < 6 ? p + digit : p));
  };
  const submit = async () => {
    if (pin.length < 4 || busy) return;
    setBusy(true);
    try {
      await api.post('/device/pin-login', { staff_id: person.id, pin });
      onSignedIn();
    } catch (error) {
      setMessage(error instanceof RequestError ? error.message : 'Something went wrong.');
      setPin('');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (/^\d$/.test(event.key)) press(event.key);
      else if (event.key === 'Backspace') setPin((p) => p.slice(0, -1));
      else if (event.key === 'Escape') onBack();
      // Enter on a focused button already presses that button.
      else if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) void submit();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const key =
    'min-h-16 rounded-base border border-line bg-white text-2xl font-semibold active:bg-brand-soft disabled:opacity-50';
  return (
    <section className="mx-auto grid w-full max-w-xs gap-4" aria-label={`PIN for ${person.display_name}`}>
      <h2 className="text-center text-xl font-semibold">{person.display_name}</h2>
      <p className="min-h-10 text-center text-3xl tracking-[0.4em]" role="status">
        <span className="sr-only">{pin.length} digits entered</span>
        <span aria-hidden="true">
          {'●'.repeat(pin.length) || <span className="text-base tracking-normal text-quiet">Enter your PIN</span>}
        </span>
      </p>
      {message && <Notice tone="late">{message}</Notice>}
      <div className="grid grid-cols-3 gap-2">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
          <button key={digit} type="button" className={key} onClick={() => press(digit)}>
            {digit}
          </button>
        ))}
        <button type="button" className={`${key} text-base`} onClick={() => setPin((p) => p.slice(0, -1))}>
          Delete
        </button>
        <button type="button" className={key} onClick={() => press('0')}>
          0
        </button>
        <button
          type="button"
          className="min-h-16 rounded-base bg-brand font-semibold text-white disabled:opacity-50"
          disabled={pin.length < 4 || busy}
          onClick={submit}
        >
          Enter
        </button>
      </div>
      <Button look="link" onClick={onBack}>
        Someone else
      </Button>
    </section>
  );
}
