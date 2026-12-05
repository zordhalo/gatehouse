// RFC 4180 CSV: a small state-machine parser for imports and a safe cell writer for exports.

/** Rows of cells. Strips a leading BOM, accepts CRLF or LF, quoted cells with "" escapes and embedded newlines; drops blank lines. */
export function parseCsv(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0]!.trim() === ''));
}

/** One exported cell: formula triggers are neutralised with a leading ', then quoted only when needed. */
export function csvCell(v: string | null | undefined): string {
  let s = v ?? '';
  if (/^(?:[=+\-@\t\r]|\s+[=+\-@])/.test(s)) s = `'${s}`;
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export const csvRow = (cells: (string | null | undefined)[]) => cells.map(csvCell).join(',') + '\n';
