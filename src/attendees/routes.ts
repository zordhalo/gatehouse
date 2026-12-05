// Check-in, attendee list/search, CSV import and export. Owner or staff of the event's org.
// File routes: access (401/404/403) runs in onRequest before the stream is read, then event 404,
// then 413 size, then 400 content, then 409 state.
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppCtx } from '../app.ts';
import { tx as withTx, type Sql } from '../db.ts';
import { AppError, err, notFound, validation } from '../errors.ts';
import { parsePage, toPage } from '../http/pagination.ts';
import { bodyObject, EMAIL, queryStr, str } from '../http/validate.ts';
import { csvRow, parseCsv } from '../lib/csv.ts';
import { toIso } from '../lib/dto.ts';
import { ID_RE } from '../lib/ids.ts';
import { emit, ticketDto } from '../orders/core.ts';

const MAX_CSV_BYTES = 1_048_576;
const MAX_CSV_ROWS = 1000;

/** The path event, scoped to the caller's org (membership already proven), else 404. */
export async function orgEvent(sql: Sql, req: FastifyRequest) {
  const id = (req.params as any).eventId as string;
  const [ev] = ID_RE.test(id) ? await sql`select id, org_id, status from events where id = ${id} and org_id = ${req.org!.id}` : [];
  if (!ev) throw notFound();
  return ev;
}

/** The single `file` part of a multipart request, bounded at `max` bytes (413 above it). */
export async function filePart(req: FastifyRequest, max: number): Promise<Buffer> {
  if (!req.isMultipart()) throw validation('Expected multipart/form-data with a file field');
  let buf: Buffer | undefined;
  // parts() surfaces busboy's limits as errors: a second file is FilesLimitError (413), past `max` is 413.
  // Any other multipart/stream failure (no boundary, truncated body, too many fields) is malformed input: 400, never 500.
  try {
    for await (const part of req.parts({ limits: { fileSize: max, files: 1, fields: 10, parts: 20 } })) {
      if (part.type !== 'file') continue;
      if (part.fieldname !== 'file') { await part.toBuffer(); throw validation('Expected multipart/form-data with a file field'); }
      buf = await part.toBuffer();
    }
  } catch (e: any) {
    if (e instanceof AppError) throw e;
    if (e?.statusCode === 413) throw err(413, 'payload_too_large', 'File too large');
    throw validation('Malformed multipart body');
  }
  if (!buf) throw validation('Expected multipart/form-data with a file field');
  return buf;
}

const attendeeDto = (t: any) => ({
  id: t.id, order_id: t.order_id ?? null, ticket_type_id: t.ticket_type_id, ticket_type: t.ticket_type,
  holder_email: t.holder_email, holder_name: t.holder_name, code: t.code, status: t.status,
  checked_in_at: t.checked_in_at ? toIso(t.checked_in_at) : null, created_at: toIso(t.created_at),
});

export function attendeeRoutes(app: FastifyInstance, { sql, cursorKey }: AppCtx) {
  const member = { config: { access: 'org:member' as const } };
  const base = '/api/orgs/:orgId/events/:eventId';

  app.post(`${base}/check-in`, member, async (req) => {
    const ev = await orgEvent(sql, req);
    const code = str(bodyObject(req.body), 'code', { max: 128 })!;
    const out = await withTx(sql, async (tx) => {
      // One guarded UPDATE: two scanners serialise on the row and exactly one matches status = 'valid'.
      const [t] = await tx`update tickets set status = 'checked_in', checked_in_at = clock_timestamp()
        where code = ${code} and event_id = ${ev.id} and status = 'valid' returning *`;
      if (t) {
        await emit(tx, ev.org_id, 'ticket.checked_in', { ticket: ticketDto(t, false) });
        return { t };
      }
      const [x] = await tx`select status from tickets where code = ${code} and event_id = ${ev.id}`;
      if (!x) return { e: notFound() }; // unknown code and another event's ticket look the same
      return { e: x.status === 'checked_in' ? err(409, 'already_checked_in', 'Ticket is already checked in') : err(409, 'ticket_void', 'Ticket is void') };
    });
    if (out.e) throw out.e;
    return { ticket: ticketDto(out.t) };
  });

  app.get(`${base}/attendees`, member, async (req) => {
    const ev = await orgEvent(sql, req);
    if (Object.keys(req.query as object).some((k) => k.startsWith('q['))) throw validation('q is invalid'); // q[]=x
    const q = queryStr(req.query, 'q', 100) || null; // empty = no filter
    const pc = { key: cursorKey, tag: 'attendees', scope: `${ev.id}:${q ?? ''}` };
    const { limit, after } = parsePage(req.query, pc);
    // strpos, not LIKE: % _ and \ are plain characters.
    const rows = await sql`select t.*, tt.name as ticket_type from tickets t join ticket_types tt on tt.id = t.ticket_type_id
      where t.event_id = ${ev.id} and t.seq > ${after}
        and (${q}::text is null or strpos(lower(t.holder_name), lower(${q})) > 0 or strpos(lower(t.holder_email), lower(${q})) > 0)
      order by t.seq limit ${limit + 1}`;
    return toPage(rows as any[], limit, pc, attendeeDto);
  });

  app.get(`${base}/attendees.csv`, member, async (req, reply) => {
    const ev = await orgEvent(sql, req);
    async function* lines() {
      yield 'ticket_id,email,name,ticket_type,status,checked_in_at\n';
      for (let last = 0; ;) { // keyset chunks: no connection held while the client reads
        const page = await sql`select t.seq, t.id, t.holder_email, t.holder_name, tt.name as tt_name, t.status, t.checked_in_at
          from tickets t join ticket_types tt on tt.id = t.ticket_type_id where t.event_id = ${ev.id} and t.seq > ${last}
          order by t.seq limit 1000`;
        if (!page.length) return;
        yield page.map((r) => csvRow([r.id, r.holder_email, r.holder_name, r.tt_name, r.status, r.checked_in_at ? toIso(r.checked_in_at) : ''])).join('');
        last = Number(page[page.length - 1]!.seq);
      }
    }
    return reply.type('text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="attendees.csv"')
      .send(Readable.from(lines()));
  });

  app.post(`${base}/attendees/import`, member, async (req) => {
    const ev = await orgEvent(sql, req);
    const buf = await filePart(req, MAX_CSV_BYTES);
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { throw validation('File must be UTF-8'); }
    const rows = parseCsv(text);
    const header = rows[0]?.map((h) => h.trim().toLowerCase());
    if (!header || new Set(header).size !== header.length) throw validation('Header row must name email, name and ticket_type once each');
    const col = { email: header.indexOf('email'), name: header.indexOf('name'), tt: header.indexOf('ticket_type') };
    if (col.email < 0 || col.name < 0 || col.tt < 0) throw validation('Header row must name email, name and ticket_type once each');
    const data = rows.slice(1);
    if (data.length > MAX_CSV_ROWS) throw err(413, 'payload_too_large', `At most ${MAX_CSV_ROWS} rows`);

    const errors: { row: number; reason: string }[] = [];
    const valid: { row: number; email: string; name: string; tt: string }[] = [];
    data.forEach((r, i) => {
      const row = i + 1;
      if (r.length !== header.length) return errors.push({ row, reason: 'wrong number of columns' });
      const email = r[col.email]!.trim(), name = r[col.name]!.trim(), tt = r[col.tt]!.trim();
      if (email.length > 254 || !EMAIL.test(email)) return errors.push({ row, reason: 'invalid email' });
      if (!name || [...name].length > 200 || /[\u0000-\u001f\u007f]/.test(name) || !name.isWellFormed()) return errors.push({ row, reason: 'invalid name' });
      if (!tt) return errors.push({ row, reason: 'missing ticket_type' });
      valid.push({ row, email: email.toLowerCase(), name, tt });
    });

    return withTx(sql, async (tx) => {
      const [e] = await tx`select status from events where id = ${ev.id} for share`;
      if (e!.status === 'cancelled') throw err(409, 'event_cancelled', 'Event is cancelled');
      const tts = await tx`select id, seq, name, quantity - sold - held as rem from ticket_types where event_id = ${ev.id} order by seq`;
      const byName = new Map<string, any>();
      for (const t of tts) if (!byName.has(t.name.trim())) byName.set(t.name.trim(), t); // duplicate names: oldest type
      const ok = valid.filter((v) => byName.has(v.tt) || !errors.push({ row: v.row, reason: 'unknown ticket_type' }));
      const need = new Map<string, number>();
      for (const v of ok) { const id = byName.get(v.tt).id; need.set(id, (need.get(id) ?? 0) + 1); }
      const ids = [...need.keys()].sort();
      // Fresh counts under the same type locks buyers take, so an import and a buyer can't both win the last unit.
      const locked = ids.length ? await tx`select id, quantity - sold - held as rem from ticket_types where id = any(${ids}::text[]) order by id for update` : [];
      if (locked.some((t) => need.get(t.id)! > t.rem)) throw err(409, 'sold_out', 'Not enough tickets left for this import');
      if (ids.length) {
        await tx`update ticket_types t set sold = t.sold + v.n from unnest(${ids}::text[], ${ids.map((id) => need.get(id)!)}::int[]) as v(id, n) where t.id = v.id`;
        await tx`insert into tickets (event_id, ticket_type_id, holder_email, holder_name, price_cents, source)
          select ${ev.id}, v.tt, v.e, v.n, 0, 'import'
          from unnest(${ok.map((v) => byName.get(v.tt).id)}::text[], ${ok.map((v) => v.email)}::text[], ${ok.map((v) => v.name)}::text[]) with ordinality as v(tt, e, n, i)
          order by v.i`;
      }
      return { imported: ok.length, errors: errors.sort((a, b) => a.row - b.row) };
    });
  });
}
