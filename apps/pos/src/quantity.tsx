/** Minus, the number, plus: 48 px targets for a thumb. */
export function Quantity({
  name,
  value,
  min = 0,
  max = 99,
  unknown = false,
  onChange,
}: {
  name: string;
  value: number;
  min?: number;
  max?: number;
  /** Shows "?" instead of the number, for a count nobody gave yet. */
  unknown?: boolean;
  onChange: (value: number) => void;
}) {
  const button = 'min-h-12 w-11 text-2xl leading-none font-semibold text-brand disabled:opacity-40';
  return (
    <div className="flex shrink-0 items-center rounded-base border border-line bg-white">
      <button
        type="button"
        aria-label={`One ${name} less`}
        disabled={value <= min}
        onClick={() => onChange(value - 1)}
        className={button}
      >
        −
      </button>
      <output className="min-w-7 text-center text-lg font-semibold tabular-nums">{unknown ? '?' : value}</output>
      <button
        type="button"
        aria-label={`One ${name} more`}
        disabled={value >= max}
        onClick={() => onChange(value + 1)}
        className={button}
      >
        +
      </button>
    </div>
  );
}
