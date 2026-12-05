// Ticket holder routes: read one ticket, transfer it. Precedence: 401 (hook) -> 404 -> 400 -> 409.
// "Holder" = the authenticated user whose email equals tickets.holder_email, ignoring case (D107).
// Lock order (a strict subsequence of the global one): event FOR SHARE -> ticket FOR UPDATE -> webhook rows.
import type { FastifyInstance } from 'fastify';
import { withProofs } from '../crypto/pq.ts';
import type { AppCtx } from '../app.ts';
import { tx as withTx } from '../db.ts';
import { err, notFound, validation } from '../errors.ts';
import { bodyObject, EMAIL, str } from '../http/validate.ts';
import { ID_RE } from '../lib/ids.ts';
import { emit, ticketDto } from '../orders/core.ts';

const isHolder = (t: any, email: string) => String(t.holder_email).toLowerCase() === email.toLowerCase();

export function ticketRoutes(app: FastifyInstance, { sql }: AppCtx) {
  const auth = { config: { access: 'auth' as const } };

  app.get('/api/tickets/:ticketId', auth, async (req) => {
    const id = (req.params as any).ticketId as string;
    if (!ID_RE.test(id)) throw notFound();
    const [t] = await sql`select * from tickets where id = ${id}`;
    if (!t || !isHolder(t, req.user!.email)) throw notFound();
    return { ticket: (await withProofs([ticketDto(t)]))[0] }; // holder only: proof when PQ_TICKET_PROOF is on
  });

  app.post('/api/tickets/:ticketId/transfer', auth, async (req) => {
    const id = (req.params as any).ticketId as string;
    const me = req.user!.email;
    if (!ID_RE.test(id)) throw notFound();
    const [pre] = await sql`select event_id, holder_email from tickets where id = ${id}`;
    if (!pre || !isHolder(pre, me)) throw notFound();

    const to = str(bodyObject(req.body), 'to_email', { max: 254 })!;
    if (!EMAIL.test(to) || to.toLowerCase() === pre.holder_email.toLowerCase()) throw validation('to_email is invalid');

    return withTx(sql, async (tx) => {
      const [ev] = await tx`select id, org_id, status, clock_timestamp() >= starts_at as started from events
        where id = ${pre.event_id} for share`;
      const [t] = await tx`select * from tickets where id = ${id} for update`;
      // A concurrent transfer (or check-in/refund) may have won between the plain read and the lock: judge the locked row.
      if (!t || !isHolder(t, me)) throw notFound();
      if (t.holder_email.toLowerCase() === to.toLowerCase()) throw validation('to_email is invalid');
      if (ev.status !== 'published' || ev.started) throw err(409, 'transfer_closed', 'Transfers are closed for this event');
      if (t.status === 'void') throw err(409, 'ticket_void', 'Ticket is void');
      if (t.status === 'checked_in') throw err(409, 'ticket_checked_in', 'Ticket is already checked in');
      if (t.transfer_count >= 3) throw err(409, 'transfer_limit_reached', 'Transfer limit reached');

      // New code kills the old one (check-in with it now 404s). The spec lists what changes: holder_email, code, transfer_count.
      const [u] = await tx`update tickets set holder_email = ${to},
          code = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
          transfer_count = transfer_count + 1
        where id = ${id} and status = 'valid' and transfer_count < 3 returning *`;
      if (!u) throw new Error('transfer update matched no row'); // unreachable: row is locked and re-checked
      await emit(tx, ev.org_id, 'ticket.transferred',
        { ticket: ticketDto(u, false), from_email: t.holder_email, to_email: u.holder_email }, ev.id);
      return { ticket: ticketDto(u, false) }; // the caller is no longer the holder: never their new code (D108)
    });
  });
}
