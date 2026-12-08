/** '₹1,280.50' → 128050. Null when it is not an amount. Never goes through a fraction. */
export function parseRupees(text: string): number | null {
  const cleaned = text
    .replace(/₹|\b(rs|inr)\b\.?/gi, '')
    .replace(/\/[-=]\s*$/, '')
    .replace(/[,\s]/g, '');
  const match = cleaned.match(/^(\d{1,7})(?:\.(\d{1,2}))?$/);
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

/** For input fields: 28000 → '280', 9950 → '99.50'. */
export const paiseToText = (paise: number) =>
  paise % 100 === 0 ? String(paise / 100) : `${Math.floor(paise / 100)}.${String(paise % 100).padStart(2, '0')}`;
