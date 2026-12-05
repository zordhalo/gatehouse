// Step 07 helpers: multipart uploads, check-in, attendees, CSV import/export, covers, image fixtures and an
// independent RFC 4180 parser. Black-box: nothing here imports from src/.
import assert from 'node:assert/strict';
import { api, BASE, psql, publishedEvent, type Res } from './helpers.ts';

// ---- image fixtures: valid magic header plus zero padding to n bytes ----
const pad = (head: number[], n: number) => { const b = new Uint8Array(Math.max(n, head.length)); b.set(head); return b; };
export const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
export const png = (n = 2048) => pad(PNG_HEAD, n);
export const jpeg = (n = 2048) => pad([0xff, 0xd8, 0xff, 0xe0], n);
const txt = (s: string, n = 0) => { const b = new TextEncoder().encode(s); return n > b.length ? pad([...b], n) : b; };
export const gif = () => txt('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 512);
export const html = () => txt('<html><script>alert(1)</script></html>', 512);
export const svg = () => txt('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 512);
export const webp = () => txt('RIFF\x24\x00\x00\x00WEBPVP8 ', 512);
export const pdf = () => txt('%PDF-1.4\n1 0 obj<<>>endobj', 512);

// ---- multipart ----
export type UploadOpts = { field?: string; filename?: string; type?: string; bytes: Uint8Array | string; extra?: [string, string][]; second?: Uint8Array };
export function form(o: UploadOpts): FormData {
  const fd = new FormData();
  const bytes = typeof o.bytes === 'string' ? new TextEncoder().encode(o.bytes) : o.bytes;
  const blob = new Blob([bytes as BlobPart], o.type ? { type: o.type } : {});
  fd.append(o.field ?? 'file', blob, o.filename ?? 'upload.bin');
  if (o.second) fd.append(o.field ?? 'file', new Blob([o.second as BlobPart], { type: o.type ?? '' }), 'second.bin');
  for (const [k, v] of o.extra ?? []) fd.append(k, v);
  return fd;
}
/** Multipart request with the given method and path (under /api). */
export const upload = (method: string, path: string, token: string | undefined, o: UploadOpts) => api(method, path, { token, raw: form(o) });

// ---- paths ----
export const evPath = (orgId: string, eventId: string) => `/orgs/${orgId}/events/${eventId}`;

// ---- check-in ----
export const checkIn = (token: string | undefined, orgId: string, eventId: string, code: unknown) =>
  api('POST', `${evPath(orgId, eventId)}/check-in`, { token, body: { code } });

// ---- attendees ----
export const attendees = (token: string | undefined, orgId: string, eventId: string, query = '') =>
  api('GET', `${evPath(orgId, eventId)}/attendees${query ? `?${query}` : ''}`, { token });

// ---- CSV ----
export const csvCell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
/** Build CSV text: header row first, LF separators unless eol is given. */
export const makeCsv = (rows: string[][], eol = '\n') => rows.map((r) => r.map(csvCell).join(',')).join(eol) + eol;
export const HEADER = ['email', 'name', 'ticket_type'];
export const csvRows = (ttName: string, n: number, prefix = 'imp') =>
  Array.from({ length: n }, (_, i) => [`${prefix}-${i}@test.example`, `${prefix} ${i}`, ttName]);

export const importCsv = (token: string | undefined, orgId: string, eventId: string, csv: string | Uint8Array, o: Partial<UploadOpts> = {}) =>
  upload('POST', `${evPath(orgId, eventId)}/attendees/import`, token, { filename: 'a.csv', type: 'text/csv', ...o, bytes: csv });

/** Export. Returns the raw response; text is the CSV. */
export const exportCsv = (token: string | undefined, orgId: string, eventId: string) =>
  api('GET', `${evPath(orgId, eventId)}/attendees.csv`, { token });

/** Independent RFC 4180 parser (LF or CRLF record separators, quoted cells, "" escapes). Throws on malformed input. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let i = 0;
  let quoted = false;
  let started = false;
  while (i < text.length) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      cell += c; i++; continue;
    }
    if (c === '"' && cell === '' && !started) { quoted = true; started = true; i++; continue; }
    if (c === ',') { row.push(cell); cell = ''; started = false; i++; continue; }
    if (c === '\r' && text[i + 1] === '\n') i++;
    if (c === '\n' || c === '\r') { row.push(cell); rows.push(row); row = []; cell = ''; started = false; i++; continue; }
    cell += c; started = true; i++;
  }
  if (quoted) throw new Error('unterminated quote in CSV');
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

export const EXPORT_HEADER = 'ticket_id,email,name,ticket_type,seat,status,checked_in_at';

// ---- covers ----
export const putCover = (token: string | undefined, orgId: string, eventId: string, o: UploadOpts) =>
  upload('PUT', `${evPath(orgId, eventId)}/cover`, token, o);

/** Public cover GET with raw bytes (api() decodes to text, which would corrupt images). */
export async function getCover(eventId: string): Promise<{ status: number; headers: Headers; bytes: Uint8Array }> {
  const res = await fetch(`${BASE}/events/${eventId}/cover`, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
}
export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.compare(a, b) === 0;

// ---- fixtures and db probes ----
export const subscribe = (orgId: string, events = "'ticket.checked_in'") =>
  psql(`insert into webhooks(org_id, url, events, secret) values ('${orgId}', 'http://example.invalid/hook', array[${events}], 'whsec_t')`);
export const outbox = (orgId: string, type: string) =>
  Number(psql(`select count(*) from webhook_events where org_id='${orgId}' and type='${type}'`));
export const ticketRow = (id: string) => psql(`select status||'|'||coalesce(checked_in_at::text,'') from tickets where id='${id}'`);
export const counters = (ttId: string) => psql(`select sold||','||held from ticket_types where id='${ttId}'`);
export const remaining = async (eventId: string, ttId: string): Promise<number> =>
  (await api('GET', `/events/${eventId}`)).body.ticket_types.find((t: any) => t.id === ttId).remaining;
export const line = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];

/** Import `n` rows through the API and return the new attendee rows (source: import), oldest first. */
export async function importTickets(token: string, orgId: string, eventId: string, ttName: string, n: number, prefix = 'imp') {
  ok(await importCsv(token, orgId, eventId, makeCsv([HEADER, ...csvRows(ttName, n, prefix)])));
  const r = ok(await attendees(token, orgId, eventId, `limit=100&q=${prefix}-`));
  return r.body.items as any[];
}

export function ok(r: Res, status = 200) {
  assert.equal(r.status, status, `expected ${status}, got ${r.status} ${r.text.slice(0, 300)}`);
  return r;
}
