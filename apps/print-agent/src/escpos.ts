// Turns lines of text into ESC/POS, the command language of nearly every receipt printer.
// Only plain characters go out: most thermal printers cannot print Hindi or the rupee sign,
// and a control character in a dish name must never reach the printer as a command.
import type { PrintLine } from '@pos/contracts';

const ESC = 0x1b;
const GS = 0x1d;

/** Characters per line in the printer's normal font. */
export const columns = (paperMm: 58 | 80) => (paperMm === 58 ? 32 : 48);

/** Printable ASCII only. Anything else becomes a close plain form, or "?". */
export function plain(text: string) {
  return text
    .replaceAll('₹', 'Rs ')
    .replaceAll(/[‘’]/g, "'")
    .replaceAll(/[“”]/g, '"')
    .replaceAll(/[–—]/g, '-')
    .replaceAll('×', 'x')
    .normalize('NFKD')
    .replaceAll(/[̀-ͯ]/g, '') // accents: "Crème" prints as "Creme"
    .replaceAll(/[\r\n\t]/g, ' ')
    .replaceAll(/[^\x20-\x7e]/g, '?');
}

/** Breaks at spaces where it can, and inside a word only when the word is too long. */
export function wrap(text: string, width: number): string[] {
  const rows: string[] = [];
  let row = '';
  for (const word of text.split(' ')) {
    let rest = word;
    while (rest.length > width) {
      if (row) rows.push(row);
      rows.push(rest.slice(0, width));
      rest = rest.slice(width);
      row = '';
    }
    if (!row) row = rest;
    else if (row.length + 1 + rest.length <= width) row += ` ${rest}`;
    else {
      rows.push(row);
      row = rest;
    }
  }
  if (row || !rows.length) rows.push(row);
  return rows;
}

export function render(lines: PrintLine[], paperMm: 58 | 80, duplicate: boolean): Buffer {
  const out: number[] = [];
  const bytes = (...values: number[]) => out.push(...values);
  const text = (value: string) => out.push(...Buffer.from(value, 'ascii'));
  const full = columns(paperMm);

  bytes(ESC, 0x40); // reset
  const all: PrintLine[] = duplicate
    ? [{ text: 'DUPLICATE', center: true, big: true, bold: true }, { rule: true }, ...lines]
    : lines;
  for (const line of all) {
    if ('rule' in line) {
      bytes(GS, 0x21, 0x00, ESC, 0x45, 0x00, ESC, 0x61, 0x00);
      text('-'.repeat(full));
      bytes(0x0a);
      continue;
    }
    const width = line.big ? Math.floor(full / 2) : full;
    bytes(GS, 0x21, line.big ? 0x11 : 0x00); // double width and height
    bytes(ESC, 0x45, line.bold ? 1 : 0);
    bytes(ESC, 0x61, line.center ? 1 : 0);
    const left = plain(line.text);
    const right = line.right ? plain(line.right) : '';
    if (right && left.length + 1 + right.length <= width) {
      text(left + ' '.repeat(width - left.length - right.length) + right);
      bytes(0x0a);
    } else {
      for (const row of wrap(left, width)) {
        text(row);
        bytes(0x0a);
      }
      if (right) {
        bytes(ESC, 0x61, 2);
        text(right.slice(0, width));
        bytes(0x0a);
      }
    }
  }
  bytes(GS, 0x21, 0x00, ESC, 0x45, 0x00, ESC, 0x61, 0x00);
  bytes(ESC, 0x64, 4); // feed past the cutter
  bytes(GS, 0x56, 0x42, 0x00); // partial cut
  return Buffer.from(out);
}
