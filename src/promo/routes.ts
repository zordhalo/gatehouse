// Promo code CRUD (Addendum B, D104). Order: 404 event (orgEvent) -> 404 promo -> 400 body -> 409.
// Lock order: event FOR SHARE, then the promo row FOR NO KEY UPDATE (nothing else).
import type { FastifyInstance } from 'fastify';
import type { AppCtx } from '../app.ts';
import { tx as withTx, type Tx } from '../db.ts';
import { err, notFound, validation } from '../errors.ts';
import { orgEvent } from '../events/load.ts';
import { parsePage, toPage } from '../http/pagination.ts';
import { bodyObject, instant, int, str } from '../http/validate.ts';
import { ID_RE } from '../lib/ids.ts';
import { sweepEvent } from '../orders/core.ts';
import { promoDto } from './core.ts';

const cancelled = () => err(409, 'event_cancelled', 'Event is cancelled');
const lockEvent = async (tx: Tx, id: string) => (await tx`select status from events where id = ${id} for share`)[0]!;
const MAX_INT = 2_147_483_647;

function typeIds(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > 200 || !v.every((x) => typeof x === 'string' && ID_RE.test(x))) throw validation('ticket_type_ids is invalid');
  return [...new Set(v as string[])];
}

export function promoRoutes(app: FastifyInstance, { sql, cursorKey }: AppCtx) {
  const member = { config: { access: 'org:member' as const } };
  const base = '/api/orgs/:orgId/events/:eventId/promo-codes';

  app.post(base, member, async (req, reply) => {
    const ev = await orgEvent(sql, req);
    const b = bodyObject(req.body);
    const code = str(b, 'code', { min: 4, max: 32 })!;
    if (!/^[A-Za-z0-9-]{4,32}$/.test(code)) throw validation('code is invalid');
    const type = b.discount_type;
    if (type !== 'percent' && type !== 'amount') throw validation('discount_type is invalid');
    const value = int(b, 'discount_value', { min: 1, max: type === 'percent' ? 100 : Number.MAX_SAFE_INTEGER })!;
    const max = b.max_redemptions === undefined || b.max_redemptions === null ? null : int(b, 'max_redemptions', { min: 1, max: MAX_INT })!;
    const active = b.active === undefined ? true : b.active;
    if (typeof active !== 'boolean') throw validation('active is invalid');
    const s = instant(b, 'starts_at', { optional: true, nullable: true }) ?? null;
    const e = instant(b, 'ends_at', { optional: true, nullable: true }) ?? null;
    if (s && e && e <= s) throw validation('ends_at must be after starts_at');
    const ids = typeIds(b.ticket_type_ids);
    try {
      const row = await withTx(sql, async (tx) => {
        if ((await lockEvent(tx, ev.id)).status === 'cancelled') throw cancelled();
        if (ids.length) {
          const [{ n }] = await tx`select count(*)::int as n from ticket_types where event_id = ${ev.id} and id = any(${ids}::text[])`;
          if (n !== ids.length) throw validation('Unknown ticket type for this event');
        }
        return (await tx`insert into promo_codes (event_id, code, discount_type, discount_value, max_redemptions, ticket_type_ids, starts_at, ends_at, active)
          values (${ev.id}, ${code.toUpperCase()}, ${type}, ${value}, ${max}, ${ids}::text[], ${s}, ${e}, ${active}) returning *`)[0]!;
      });
      return reply.code(201).send({ promo_code: promoDto(row) });
    } catch (x: any) {
      if (x?.code === '23505' && x?.constraint_name === 'promo_event_code') throw err(409, 'promo_code_taken', 'Promo code already exists for this event');
      throw x;
    }
  });

  app.get(base, member, async (req) => {
    const ev = await orgEvent(sql, req);
    const pc = { key: cursorKey, tag: 'promo-codes', scope: ev.id };
    const { limit, after } = parsePage(req.query, pc);
    await sweepEvent(sql, ev.id); // redemptions never count a hold past its expires_at
    const rows = await sql`select * from promo_codes where event_id = ${ev.id} and seq > ${after} order by seq limit ${limit + 1}`;
    return toPage(rows as any[], limit, pc, promoDto);
  });

  app.patch(`${base}/:promoId`, member, async (req) => {
    const ev = await orgEvent(sql, req);
    const pid = (req.params as any).promoId as string;
    const [pre] = ID_RE.test(pid) ? await sql`select * from promo_codes where id = ${pid} and event_id = ${ev.id}` : [];
    if (!pre) throw notFound();
    const b = bodyObject(req.body);
    for (const k of Object.keys(b)) if (!['max_redemptions', 'ends_at', 'active'].includes(k)) throw validation(`${k} cannot be changed`);
    const max = 'max_redemptions' in b ? (b.max_redemptions === null ? null : int(b, 'max_redemptions', { min: 1, max: MAX_INT })!) : undefined;
    const end = instant(b, 'ends_at', { optional: true, nullable: true });
    if (end && pre.starts_at && end <= pre.starts_at) throw validation('ends_at must be after starts_at'); // starts_at is immutable
    if ('active' in b && typeof b.active !== 'boolean') throw validation('active is invalid');
    await sweepEvent(sql, ev.id);
    const row = await withTx(sql, async (tx) => {
      if ((await lockEvent(tx, ev.id)).status === 'cancelled') throw cancelled();
      const [p] = await tx`select * from promo_codes where id = ${pre.id} for no key update`;
      if (max !== undefined && max !== null && max < p!.redemptions) throw err(409, 'max_redemptions_below_used', 'max_redemptions is below the redemptions already used');
      const next = {
        max_redemptions: max === undefined ? p!.max_redemptions : max,
        ends_at: end === undefined ? p!.ends_at : end,
        active: 'active' in b ? b.active : p!.active,
      };
      return (await tx`update promo_codes set max_redemptions = ${next.max_redemptions}, ends_at = ${next.ends_at}, active = ${next.active as boolean}
        where id = ${p!.id} returning *`)[0]!;
    });
    return { promo_code: promoDto(row) };
  });
}
