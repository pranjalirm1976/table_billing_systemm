// The printed bill as a PDF, one long page like the paper roll. Written by hand: the receipt
// is lines of fixed-width text, and Courier is built into every PDF reader, so no library and
// no font file. Courier knows Latin-1 only: ₹ becomes "Rs", other letters a "?".
import type { PrintLine } from '@pos/contracts';

const WIDTH = 42; // characters on a line, as on 80 mm paper
const SIZE = 9;
const BIG = 12;
const LEADING = 12;
const MARGIN = 18;
const CHAR = SIZE * 0.6; // Courier is 600/1000 of an em wide

/** One line of text on the page, Latin-1, with PDF's three special characters escaped. */
const latin = (text: string) =>
  text
    .replaceAll('₹', 'Rs ')
    .replace(/[^\x20-\x7e\xa0-\xff]/g, '?')
    .replace(/[\\()]/g, (c) => `\\${c}`);

/** Lines that fit the width: long dish names wrap, the amount stays on the last line. */
function layout(lines: PrintLine[]) {
  const out: { text: string; big: boolean; bold: boolean; rule?: boolean }[] = [];
  for (const line of lines) {
    if ('rule' in line) {
      out.push({ text: '', big: false, bold: false, rule: true });
      continue;
    }
    const width = line.big ? Math.floor((WIDTH * SIZE) / BIG) : WIDTH;
    const right = line.right ?? '';
    const words = line.text.split(' ');
    const rows: string[] = [];
    let row = '';
    for (const word of words) {
      if (row && `${row} ${word}`.length > width) {
        rows.push(row);
        row = word;
      } else row = row ? `${row} ${word}` : word;
    }
    rows.push(row);
    const last = rows.length - 1;
    if (right && (rows[last] ?? '').length + right.length + 1 > width) rows.push('');
    rows.forEach((text, i) => {
      const isLast = i === rows.length - 1;
      let shown = text;
      if (line.center) shown = text.padStart(Math.floor((width + text.length) / 2)).padEnd(width);
      if (isLast && right) shown = text.padEnd(width - right.length) + right;
      out.push({ text: shown, big: Boolean(line.big), bold: Boolean(line.bold) });
    });
  }
  return out;
}

export function receiptPdf(lines: PrintLine[]): Buffer {
  const rows = layout(lines);
  const pageWidth = Math.ceil(WIDTH * CHAR + 2 * MARGIN);
  const height = rows.reduce((a, r) => a + (r.big ? BIG + 4 : LEADING), 0);
  const pageHeight = Math.ceil(height + 2 * MARGIN);

  let y = pageHeight - MARGIN;
  const ops: string[] = [];
  for (const row of rows) {
    const size = row.big ? BIG : SIZE;
    y -= row.big ? BIG + 4 : LEADING;
    if (row.rule) {
      const mid = y + LEADING / 2;
      ops.push(`0.5 w ${MARGIN} ${mid} m ${pageWidth - MARGIN} ${mid} l S`);
      continue;
    }
    if (!row.text.trim()) continue;
    ops.push(`BT /${row.bold ? 'F2' : 'F1'} ${size} Tf ${MARGIN} ${y} Td (${latin(row.text)}) Tj ET`);
  }
  const content = ops.join('\n');

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>`,
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold /Encoding /WinAnsiEncoding >>',
  ];
  let pdf = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
