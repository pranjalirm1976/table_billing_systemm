import {
  type ComponentProps,
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { RequestError } from './api.ts';

export { api, apiUrl, newKey, RequestError } from './api.ts';
export { FOOD_LABELS, FoodMark } from './food-mark.tsx';
export { TwoStepSetup } from './two-step.tsx';

const BUTTON = {
  primary: 'px-4 bg-brand text-white hover:bg-brand-dark',
  plain: 'px-4 bg-white text-ink border border-line hover:border-quiet',
  danger: 'px-4 bg-white text-late border border-late hover:bg-late-soft',
  link: 'text-brand underline underline-offset-4 hover:text-brand-dark',
};

export function Button({
  look = 'primary',
  className = '',
  ...props
}: ComponentProps<'button'> & { look?: keyof typeof BUTTON }) {
  return (
    <button
      type="button"
      {...props}
      className={`min-h-12 rounded-base font-semibold disabled:opacity-50 ${BUTTON[look]} ${className}`}
    />
  );
}

export function Notice({ tone = 'info', children }: { tone?: 'info' | 'wait' | 'late'; children: ReactNode }) {
  const look = {
    info: 'bg-brand-soft text-brand-dark',
    wait: 'bg-wait-soft text-wait',
    late: 'bg-late-soft text-late',
  }[tone];
  return (
    <p role={tone === 'late' ? 'alert' : 'status'} className={`rounded-base px-4 py-3 ${look}`}>
      {children}
    </p>
  );
}

// ── Forms ───────────────────────────────────────────────────────────────────

const FieldErrors = createContext<Record<string, string>>({});

export type FormValues = Record<string, string>;

/**
 * Collects its fields by name. An error thrown by `onSubmit` appears at the field it
 * belongs to, or above the button.
 */
export function Form({
  onSubmit,
  submit,
  look,
  secondary,
  children,
}: {
  onSubmit: (values: FormValues) => Promise<unknown>;
  submit: string;
  look?: 'primary' | 'danger';
  secondary?: ReactNode;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; fields: Record<string, string> } | null>(null);
  const form = useRef<HTMLFormElement>(null);

  return (
    <form
      ref={form}
      noValidate
      className="grid gap-4"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setError(null);
        try {
          const entries = [...new FormData(event.currentTarget)].map(([k, v]) => [k, String(v)]);
          await onSubmit(Object.fromEntries(entries));
        } catch (caught) {
          if (!(caught instanceof RequestError)) console.error(caught);
          const known = caught instanceof RequestError ? caught : new RequestError(0, '', 'Something went wrong.');
          const shown = Object.fromEntries(
            Object.entries(known.fields).filter(([name]) => form.current?.elements.namedItem(name)),
          );
          setError({ message: Object.keys(shown).length ? '' : known.message, fields: shown });
        } finally {
          setBusy(false);
        }
      }}
    >
      <FieldErrors value={error?.fields ?? {}}>{children}</FieldErrors>
      {error?.message && <Notice tone="late">{error.message}</Notice>}
      <div className="flex flex-wrap items-center gap-4">
        <Button type="submit" look={look} disabled={busy}>
          {submit}
        </Button>
        {secondary}
      </div>
    </form>
  );
}

const CONTROL = 'min-h-12 w-full rounded-base border bg-white px-3 text-base';

function Labelled({
  label,
  hint,
  name,
  children,
}: {
  label: string;
  hint?: string;
  name: string;
  children: (props: {
    id: string;
    name: string;
    'aria-invalid': boolean;
    'aria-describedby': string;
    className: string;
  }) => ReactNode;
}) {
  const id = useId();
  const error = useContext(FieldErrors)[name];
  return (
    <div className="grid content-start gap-1">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      {children({
        id,
        name,
        'aria-invalid': Boolean(error),
        'aria-describedby': `${id}-note`,
        className: `${CONTROL} ${error ? 'border-late' : 'border-line'}`,
      })}
      <p id={`${id}-note`} className={`text-sm ${error ? 'text-late' : 'text-quiet'}`}>
        {error ?? hint}
      </p>
    </div>
  );
}

type Wrapped<T extends 'input' | 'select'> = Omit<ComponentProps<T>, 'name'> & {
  label: string;
  hint?: string;
  name: string;
};

export const Field = ({ label, hint, name, ...props }: Wrapped<'input'>) => (
  <Labelled label={label} hint={hint} name={name}>
    {(control) => <input {...control} {...props} />}
  </Labelled>
);

export const Select = ({ label, hint, name, ...props }: Wrapped<'select'>) => (
  <Labelled label={label} hint={hint} name={name}>
    {(control) => <select {...control} {...props} />}
  </Labelled>
);

export function RadioGroup({
  label,
  name,
  options,
  defaultValue,
}: {
  label: string;
  name: string;
  options: [value: string, label: ReactNode][];
  defaultValue?: string;
}) {
  const error = useContext(FieldErrors)[name];
  return (
    <fieldset>
      <legend className="mb-1 font-medium">{label}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map(([value, text]) => (
          <label
            key={value}
            className={`flex min-h-12 items-center gap-2 rounded-base border bg-white px-3 has-checked:border-brand has-checked:bg-brand-soft ${error ? 'border-late' : 'border-line'}`}
          >
            <input
              type="radio"
              name={name}
              value={value}
              defaultChecked={value === defaultValue}
              className="size-5 accent-brand"
            />
            {text}
          </label>
        ))}
      </div>
      {error && <p className="mt-1 text-sm text-late">{error}</p>}
    </fieldset>
  );
}

/** For buttons outside a form: runs the work once and keeps its error to show. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (caught) {
      if (!(caught instanceof RequestError)) console.error(caught);
      setError(caught instanceof RequestError ? caught.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };
  return { run, busy, error: error && <Notice tone="late">{error}</Notice> };
}

// ── Layout ──────────────────────────────────────────────────────────────────

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      aria-labelledby={heading}
      className="m-auto w-[min(32rem,calc(100vw-2rem))] rounded-base bg-white p-6 text-ink"
    >
      <div className="mb-4 flex items-start justify-between gap-4">
        <h2 id={heading} className="text-xl font-semibold">
          {title}
        </h2>
        <Button look="link" className="-my-3" onClick={() => ref.current?.close()}>
          Close
        </Button>
      </div>
      {children}
    </dialog>
  );
}

/** The narrow page used before anyone is signed in. */
export function Entrance({ title, intro, children }: { title: string; intro?: ReactNode; children: ReactNode }) {
  return (
    <main className="mx-auto grid min-h-dvh w-full max-w-md content-center gap-6 px-5 py-10">
      <header className="grid gap-2">
        <h1 className="text-3xl font-semibold">{title}</h1>
        {intro && <p className="text-quiet">{intro}</p>}
      </header>
      {children}
    </main>
  );
}

export function Section({ title, intro, children }: { title: string; intro?: ReactNode; children: ReactNode }) {
  return (
    <section className="grid gap-4 border-t border-line py-6 lg:grid-cols-[16rem_minmax(0,32rem)] lg:gap-10">
      <header className="grid content-start gap-1">
        <h2 className="text-lg font-semibold">{title}</h2>
        {intro && <p className="text-sm text-quiet">{intro}</p>}
      </header>
      <div className="grid content-start gap-4">{children}</div>
    </section>
  );
}

export const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
export const formatTime = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
export const formatClock = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
export const formatRupees = (paise: number) =>
  (paise / 100).toLocaleString('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
    minimumFractionDigits: 0,
  });
