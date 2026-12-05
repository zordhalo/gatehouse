// Waitlist join / leave / position. Every write takes the ticket type row lock, the same lock buy,
// release and promote() use, so "sold out?" is atomic with release and positions follow commit order.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppCtx } from '../app.ts';
import { tx as withTx } from '../db.ts';
import { err, notFound } from '../errors.ts';
import { ID_RE } from '../lib/ids.ts';
import { sweepEvent } from '../orders/core.ts';

const position = async (q: any, ttId: string, uid: string) => (await q`select count(*)::int as position from waitlist_entries
  where ticket_type_id = ${ttId} and seq <= (select seq from waitlist_entries where ticket_type_id = ${ttId} and user_id = ${uid})`)[0]!.position as number;

export function waitlistRoutes(app: FastifyInstance, { sql }: AppCtx) {
  const auth = { config: { access: 'auth' as const } };
  const path = '/api/events/:eventId/ticket-types/:ttId/waitlist';

  /** Published event + its ticket type, else one 404 for every other case. */
  async function target(req: FastifyRequest) {
    const { eventId, ttId } = req.params as { eventId: string; ttId: string };
    if (!ID_RE.test(eventId) || !ID_RE.test(ttId)) throw notFound();
    const [r] = await sql`select 1 from ticket_types t join events e on e.id = t.event_id
      where t.id = ${ttId} and e.id = ${eventId} and e.status = 'published'`;
    if (!r) throw notFound();
    return { eventId, ttId, uid: req.user!.id };
  }

  app.post(path, auth, async (req, reply) => {
    const { eventId, ttId, uid } = await target(req);
    await sweepEvent(sql, eventId); // overdue holds are released (and promoted) before "sold out?" is judged
    const pos = await withTx(sql, async (tx) => {
      const [ev] = await tx`select status, clock_timestamp() >= starts_at as started from events where id = ${eventId} for share`;
      if (!ev || ev.status !== 'published') throw notFound();
      const [tt] = await tx`select quantity - sold - held as rem,
          (sales_start is null or clock_timestamp() >= sales_start) and (sales_end is null or clock_timestamp() < sales_end) as open
        from ticket_types where id = ${ttId} for update`;
      if (ev.started || !tt!.open) throw err(409, 'sales_closed', 'Sales are closed');
      if (tt!.rem > 0) throw err(409, 'not_sold_out', 'Tickets are still available');
      const [row] = await tx`insert into waitlist_entries (ticket_type_id, user_id) values (${ttId}, ${uid})
        on conflict (ticket_type_id, user_id) do nothing returning seq`;
      if (!row) throw err(409, 'already_on_waitlist', 'Already on the waitlist');
      return position(tx, ttId, uid);
    });
    return reply.code(201).send({ position: pos });
  });

  app.delete(path, auth, async (req, reply) => {
    const { ttId, uid } = await target(req);
    const gone = await withTx(sql, async (tx) => {
      await tx`select 1 from ticket_types where id = ${ttId} for update`; // excludes promote()'s head-of-line delete
      return (await tx`delete from waitlist_entries where ticket_type_id = ${ttId} and user_id = ${uid} returning 1`).length;
    });
    if (!gone) throw notFound();
    return reply.code(204).send();
  });

  app.get(`${path}/me`, auth, async (req) => {
    const { ttId, uid } = await target(req);
    const pos = await position(sql, ttId, uid);
    if (!pos) throw notFound();
    return { position: pos };
  });
}
