// Public seat map: GET /api/events/:eventId/ticket-types/:ttId/seats
import type { FastifyInstance } from 'fastify';
import type { AppCtx } from '../app.ts';
import { notFound } from '../errors.ts';
import { parsePage, toPage } from '../http/pagination.ts';
import { ID_RE } from '../lib/ids.ts';
import { sweepEvent } from '../orders/core.ts';

export function seatRoutes(app: FastifyInstance, { sql, cursorKey }: AppCtx) {
  app.get('/api/events/:eventId/ticket-types/:ttId/seats', { config: { access: 'public' as const } }, async (req) => {
    const { eventId, ttId } = req.params as { eventId: string; ttId: string };
    if (!ID_RE.test(eventId) || !ID_RE.test(ttId)) throw notFound();
    // draft, cancelled, unknown, foreign ticket type, unseated type: one 404
    const [t] = await sql`select t.seated from ticket_types t join events e on e.id = t.event_id
      where t.id = ${ttId} and e.id = ${eventId} and e.status = 'published'`;
    if (!t || !t.seated) throw notFound();
    await sweepEvent(sql, eventId); // an overdue hold is never shown as held
    const pc = { key: cursorKey, tag: 'seats', scope: ttId };
    const { limit, after } = parsePage(req.query, pc);
    const rows = await sql`select id as seq, label, status from seats where ticket_type_id = ${ttId} and id > ${after}
      order by id limit ${limit + 1}`;
    return toPage(rows as any[], limit, pc, (r) => ({ label: r.label, status: r.status }));
  });
}
