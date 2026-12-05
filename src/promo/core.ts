// Promo codes (Addendum B, D102-D104). Every function takes the transaction handle and runs inside the
// caller's order-create / release transaction. Lock order: idempotency row -> event -> orders -> promo -> ticket types.
// Promo row locks are FOR NO KEY UPDATE (an order insert takes a KEY SHARE on the promo row via the FK).
import type { Tx } from '../db.ts';
import { err, validation } from '../errors.ts';
import { toIso } from '../lib/dto.ts';

export type Promo = { id: string; discount_type: 'percent' | 'amount'; discount_value: number; ttIds: string[] /* [] = all */ };

const CODE_RE = /^[A-Za-z0-9-]{4,32}$/;
const LIVE = ['pending', 'paid', 'partially_refunded', 'refunded'];
const invalid = () => err(400, 'invalid_promo_code', 'Invalid promo code'); // one message for every invalid case: no oracle

/** undefined/null = no code (null); non-string = 400 validation_error; malformed string = 400 invalid_promo_code. */
export function normCode(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw validation('promo_code is invalid');
  if (!CODE_RE.test(raw)) throw invalid();
  return raw.toUpperCase();
}

/** Lock the code row (DB clock for the window); 400 invalid_promo_code if missing, inactive or outside its window. */
export async function lockPromo(tx: Tx, eventId: string, code: string): Promise<Promo> {
  const [p] = await tx`select id, discount_type, discount_value, ticket_type_ids, active,
      (starts_at is null or clock_timestamp() >= starts_at) and (ends_at is null or clock_timestamp() < ends_at) as in_window
    from promo_codes where event_id = ${eventId} and code = ${code} for no key update`;
  if (!p || !p.active || !p.in_window) throw invalid();
  return { id: p.id, discount_type: p.discount_type, discount_value: Number(p.discount_value), ttIds: p.ticket_type_ids };
}

/** 400 invalid_promo_code if no ticket type in the order is eligible. */
export function assertApplies(p: Promo, ttIds: string[]): void {
  if (p.ttIds.length && !ttIds.some((id) => p.ttIds.includes(id))) throw invalid();
}

/** 409 promo_code_already_used (live order by this user) before 409 promo_code_exhausted (guarded increment). */
export async function redeem(tx: Tx, p: Promo, userId: string): Promise<void> {
  const [used] = await tx`select 1 from orders where promo_code_id = ${p.id} and user_id = ${userId}
    and status = any(${LIVE}::text[]) limit 1`;
  if (used) throw err(409, 'promo_code_already_used', 'Promo code already used');
  const r = await tx`update promo_codes set redemptions = redemptions + 1
    where id = ${p.id} and (max_redemptions is null or redemptions < max_redemptions) returning 1 as ok`;
  if (!r.length) throw err(409, 'promo_code_exhausted', 'Promo code exhausted');
}

/** Release the redemptions of orders that just left the live set (cancelled/expired). Promo ids ascending. */
export async function releaseFor(tx: Tx, orders: { promo_code_id: string | null }[]): Promise<void> {
  const n = new Map<string, number>();
  for (const o of orders) if (o.promo_code_id) n.set(o.promo_code_id, (n.get(o.promo_code_id) ?? 0) + 1);
  if (!n.size) return;
  const ids = [...n.keys()].sort();
  await tx`select id from promo_codes where id = any(${ids}::text[]) order by id for no key update`;
  await tx`update promo_codes p set redemptions = greatest(p.redemptions - v.n, 0)
    from unnest(${ids}::text[], ${ids.map((i) => n.get(i)!)}::int[]) as v(id, n) where p.id = v.id`;
}

/** Per-unit discount in cents; fees are never discounted. 0 when the ticket type is not eligible. */
export function unitDiscount(p: Promo | null, priceCents: number, ttId: string): number {
  if (!p || (p.ttIds.length && !p.ttIds.includes(ttId))) return 0;
  return p.discount_type === 'percent' ? Math.floor((priceCents * p.discount_value) / 100) : Math.min(p.discount_value, priceCents);
}

export const promoDto = (p: any) => ({
  id: p.id, code: p.code, discount_type: p.discount_type, discount_value: Number(p.discount_value),
  max_redemptions: p.max_redemptions ?? null, redemptions: p.redemptions, ticket_type_ids: p.ticket_type_ids,
  starts_at: p.starts_at ? toIso(p.starts_at) : null, ends_at: p.ends_at ? toIso(p.ends_at) : null,
  active: p.active, created_at: toIso(p.created_at),
});
