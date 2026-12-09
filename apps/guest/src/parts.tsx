import { Button } from '@pos/ui';
import { type ReactNode, useEffect, useId, useRef } from 'react';

/** Comes from the bottom edge, where the thumb is. Its button stays visible while the rest scrolls. */
export function Sheet({
  title,
  onClose,
  footer,
  children,
}: {
  title: string;
  onClose: () => void;
  footer: (close: () => void) => ReactNode;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => ref.current?.showModal(), []);
  const close = () => ref.current?.close();
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape and the Close button do the same
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(event) => event.target === ref.current && close()}
      aria-labelledby={heading}
      className="mx-auto mt-auto mb-0 w-full max-w-2xl rounded-t-base bg-white text-ink"
    >
      <div className="flex max-h-[88dvh] flex-col">
        <div className="flex items-start justify-between gap-4 px-4 pt-4 pb-2">
          <h2 id={heading} className="text-xl font-semibold">
            {title}
          </h2>
          <Button look="link" className="-my-3" onClick={close}>
            Close
          </Button>
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain px-4">{children}</div>
        <div className="border-t border-line px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">{footer(close)}</div>
      </div>
    </dialog>
  );
}

export function Stepper({
  name,
  value,
  min = 0,
  max,
  disabled,
  onChange,
}: {
  name: string;
  value: number;
  min?: number;
  max: number;
  disabled?: boolean;
  onChange: (value: number) => void;
}) {
  const button = 'min-h-12 w-9 grow text-2xl leading-none font-semibold text-brand disabled:opacity-40';
  return (
    <div className="flex items-center rounded-base border border-brand bg-white">
      <button
        type="button"
        aria-label={`One ${name} less`}
        disabled={disabled || value <= min}
        onClick={() => onChange(value - 1)}
        className={button}
      >
        −
      </button>
      <output className="min-w-6 text-center text-lg font-semibold tabular-nums">{value}</output>
      <button
        type="button"
        aria-label={`One ${name} more`}
        disabled={disabled || value >= max}
        onClick={() => onChange(value + 1)}
        className={button}
      >
        +
      </button>
    </div>
  );
}
