import { toIso } from '../lib/dto.ts';

export const eventDto = (e: any) => ({
  id: e.id, org_id: e.org_id, title: e.title, description: e.description, timezone: e.timezone,
  starts_at_local: e.starts_local, ends_at_local: e.ends_local, starts_at: toIso(e.starts_at), ends_at: toIso(e.ends_at),
  status: e.status, team_id: e.team_id ?? null, tax_rate_bps: Number(e.tax_rate_bps ?? 0), cover_url: e.has_cover ? `/api/events/${e.id}/cover` : null,
  created_at: toIso(e.created_at), updated_at: toIso(e.updated_at),
});

export const ticketTypeDto = (t: any) => ({
  id: t.id, event_id: t.event_id, name: t.name, price_cents: t.price_cents, fee_cents: Number(t.fee_cents ?? 0),
  seated: !!t.seated, quantity: t.quantity,
  max_per_order: t.max_per_order, sales_start: t.sales_start ? toIso(t.sales_start) : null,
  sales_end: t.sales_end ? toIso(t.sales_end) : null, remaining: t.quantity - t.sold - t.held, created_at: toIso(t.created_at),
});
