// Webhook subscriptions: owners manage all of the org's; a team lead (Addendum A, D89/D90) manages only their own,
// which receive events only for events they lead when the event fires. The secret is returned once, at creation.
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppCtx } from '../app.ts';
import { notFound, validation } from '../errors.ts';
import { parsePage, toPage } from '../http/pagination.ts';
import { bodyObject } from '../http/validate.ts';
import { toIso } from '../lib/dto.ts';
import { ID_RE, newId } from '../lib/ids.ts';
import { checkWebhookUrl } from './ssrf.ts';
import { box, ENC_MARKER, seal } from '../crypto/secretbox.ts';

export const EVENT_TYPES = ['order.paid', 'order.refunded', 'ticket.checked_in', 'waitlist.promoted', 'event.cancelled', 'ticket.transferred'];

const webhookDto = (w: any) => ({ id: w.id, org_id: w.org_id, url: w.url, events: w.events, created_at: toIso(w.created_at) });
const attemptDto = (a: any) => ({
  id: a.id, event_id: a.event_id, type: a.type, attempt: a.attempt_no, status_code: a.status_code ?? null, created_at: toIso(a.created_at),
});

export function webhookRoutes(app: FastifyInstance, { sql, cfg, cursorKey }: AppCtx) {
  const owner = { config: { access: 'org:lead' as const } };
  /** Owners see every webhook of the org; leads only those they created. */
  const mine = (req: any) => (req.scope.owner ? sql`true` : sql`created_by = ${req.user.id}`);

  app.post('/api/orgs/:orgId/webhooks', owner, async (req, reply) => {
    const b = bodyObject(req.body);
    const events = b.events;
    if (!Array.isArray(events) || events.length < 1 || events.length > 20 || events.some((e) => typeof e !== 'string' || !EVENT_TYPES.includes(e))) {
      throw validation(`events must be a non-empty list of: ${EVENT_TYPES.join(', ')}`);
    }
    const why = await checkWebhookUrl(b.url, cfg.webhookAllowedHosts);
    if (why) throw validation('url must be a public http or https URL');
    const secret = `whsec_${randomBytes(32).toString('base64url')}`;
    const id = newId('wh');
    const enc = box.encryptNew ? seal(id, secret) : null; // step 11 (d): the column then holds only the marker
    const [w] = await sql`insert into webhooks (id, org_id, url, events, secret, secret_enc, secret_key_version, created_by, lead_scoped)
      values (${id}, ${req.org!.id}, ${b.url as string}, ${[...new Set(events as string[])]}::text[], ${enc ? ENC_MARKER : secret}, ${enc},
              ${enc ? 1 : null}, ${req.user!.id}, ${!req.scope!.owner})
      returning *`;
    return reply.code(201).send({ webhook: webhookDto(w), secret });
  });

  app.get('/api/orgs/:orgId/webhooks', owner, async (req) => {
    const pc = { key: cursorKey, tag: 'webhooks', scope: req.scope!.owner ? req.org!.id : `${req.org!.id}:${req.user!.id}` };
    const { limit, after } = parsePage(req.query, pc);
    const rows = await sql`select id, seq, org_id, url, events, created_at from webhooks
      where org_id = ${req.org!.id} and ${mine(req)} and seq > ${after} order by seq limit ${limit + 1}`;
    return toPage(rows as any[], limit, pc, webhookDto);
  });

  app.delete('/api/orgs/:orgId/webhooks/:webhookId', owner, async (req, reply) => {
    const id = (req.params as any).webhookId as string;
    const gone = ID_RE.test(id) ? await sql`delete from webhooks where id = ${id} and org_id = ${req.org!.id} and ${mine(req)} returning 1` : [];
    if (!gone.length) throw notFound();
    return reply.code(204).send();
  });

  app.get('/api/orgs/:orgId/webhooks/:webhookId/deliveries', owner, async (req) => {
    const id = (req.params as any).webhookId as string;
    const [w] = ID_RE.test(id) ? await sql`select id from webhooks where id = ${id} and org_id = ${req.org!.id} and ${mine(req)}` : [];
    if (!w) throw notFound();
    const pc = { key: cursorKey, tag: 'webhook-deliveries', scope: id };
    const { limit, after } = parsePage(req.query, pc);
    const rows = await sql`select a.*, e.type from webhook_delivery_attempts a join webhook_events e on e.id = a.event_id
      where a.webhook_id = ${id} and a.seq > ${after} order by a.seq limit ${limit + 1}`;
    return toPage(rows as any[], limit, pc, attemptDto);
  });
}
