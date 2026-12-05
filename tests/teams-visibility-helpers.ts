// Addendum A (Teams) helpers for the visibility + leads suites. Black-box (HTTP + psql only). Own copy on purpose:
// does not import tests/teams-helpers.ts, does not edit the shared helpers.
import assert from 'node:assert/strict';
import {
  addMember, api, buyTicket, createEvent, createTicketType, expectStatus, paidOrder, psql, publishEvent, publishedEvent, register,
  setupTenant, uniq, type Actor, type Res,
} from './helpers.ts';

export const line = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];

// ---- team API wrappers (raw: return the Res) ----
export const postTeam = (token: string | undefined, orgId: string, body: Record<string, unknown>) =>
  api('POST', `/orgs/${orgId}/teams`, { token, body });
export const postMember = (token: string | undefined, orgId: string, teamId: string, userId: string, role: 'lead' | 'member') =>
  api('POST', `/orgs/${orgId}/teams/${teamId}/members`, { token, body: { user_id: userId, role } });
export const delMember = (token: string | undefined, orgId: string, teamId: string, userId: string) =>
  api('DELETE', `/orgs/${orgId}/teams/${teamId}/members/${userId}`, { token });

// ---- team API wrappers (asserting) ----
export async function mkTeam(token: string, orgId: string, name: string, parent?: string) {
  const r = await postTeam(token, orgId, parent ? { name, parent_team_id: parent } : { name });
  expectStatus(r, 201);
  return r.body.team as { id: string; name: string; parent_team_id: string | null };
}
export async function mkMember(token: string, orgId: string, teamId: string, userId: string, role: 'lead' | 'member') {
  const r = await postMember(token, orgId, teamId, userId, role);
  expectStatus(r, 201);
  return r.body;
}

// ---- event-scoped route wrappers ----
export const evp = (orgId: string, eventId: string) => `/orgs/${orgId}/events/${eventId}`;
export const patchEvent = (token: string | undefined, orgId: string, eventId: string, body: Record<string, unknown>) =>
  api('PATCH', evp(orgId, eventId), { token, body });
export const createEventRaw = (token: string | undefined, orgId: string, body: Record<string, unknown> = {}) =>
  api('POST', `/orgs/${orgId}/events`, {
    token,
    body: { title: 'Team Event', description: 'd', timezone: 'America/Toronto', starts_at_local: '2027-06-01T10:00', ends_at_local: '2027-06-01T12:00', ...body },
  });

export type Key = 'none' | 'toronto' | 'music' | 'jazz' | 'sports';
export const KEYS: Key[] = ['none', 'toronto', 'music', 'jazz', 'sports'];
const PRICE: Record<Key, number> = { none: 1000, toronto: 2000, music: 4000, jazz: 8000, sports: 16000 };

/**
 * One org: owner; Toronto > {Music, Sports}; Music > Jazz.
 * Staff: leadToronto (lead of Toronto), leadMusic (lead of Music), memberJazz (member of Jazz),
 * memberSports (member of Sports), staffNoTeam. Five published events (one priced ticket type each) and one
 * paid order per event bought by its own buyer.
 */
export async function buildTree() {
  const t = await setupTenant(); // owner, staff (unused, left in no team), outsider
  const orgId = t.org.id as string;
  const o = t.owner.token;
  const mk = async (name: string) => { const a = await register({ name }); expectStatus(await addMember(o, orgId, a.email, 'staff'), 201); return a; };
  const [leadToronto, leadMusic, memberJazz, memberSports, staffNoTeam] = await Promise.all(
    ['Lead Toronto', 'Lead Music', 'Member Jazz', 'Member Sports', 'Staff No Team'].map(mk));
  const toronto = await mkTeam(o, orgId, 'Toronto');
  const [music, sports] = await Promise.all([mkTeam(o, orgId, 'Music', toronto.id), mkTeam(o, orgId, 'Sports', toronto.id)]);
  const jazz = await mkTeam(o, orgId, 'Jazz', music.id);
  await Promise.all([
    mkMember(o, orgId, toronto.id, leadToronto!.user.id, 'lead'),
    mkMember(o, orgId, music.id, leadMusic!.user.id, 'lead'),
    mkMember(o, orgId, jazz.id, memberJazz!.user.id, 'member'),
    mkMember(o, orgId, sports.id, memberSports!.user.id, 'member'),
  ]);
  const teams = { toronto, music, sports, jazz };
  const teamOf: Record<Key, string | null> = { none: null, toronto: toronto.id, music: music.id, jazz: jazz.id, sports: sports.id };
  const ev = {} as Record<Key, { event: any; tt: any; buyer: Actor; order: any; tickets: any[] }>;
  await Promise.all(KEYS.map(async (k) => {
    const { event, tt } = await publishedEvent(o, orgId, { price_cents: PRICE[k], quantity: 50, max_per_order: 10 }, { team_id: teamOf[k], title: `ev-${k}` });
    const buyer = await register({ name: `Buyer ${k}` });
    const paid = await paidOrder(buyer.token, event.id, line(tt.id));
    ev[k] = { event, tt, buyer, order: paid.order, tickets: paid.tickets };
  }));
  return { t, orgId, owner: t.owner, outsider: t.outsider, teams, teamOf, ev, price: PRICE,
    leadToronto: leadToronto!, leadMusic: leadMusic!, memberJazz: memberJazz!, memberSports: memberSports!, staffNoTeam: staffNoTeam! };
}
export type Tree = Awaited<ReturnType<typeof buildTree>>;

/** Extra staff user added to the org (in no team yet). */
export async function extraStaff(f: Tree, name = 'Extra Staff') {
  const a = await register({ name });
  expectStatus(await addMember(f.owner.token, f.orgId, a.email, 'staff'), 201);
  return a;
}

/** Pay a fresh order on an event with a fresh buyer. Returns the paid order id (the order.paid outbox row names it). */
export async function payNew(f: Tree, k: Key): Promise<{ orderId: string; ticketIds: string[]; buyer: Actor }> {
  const buyer = await register({ name: `Buyer ${k} ${uniq()}` });
  const p = await paidOrder(buyer.token, f.ev[k].event.id, line(f.ev[k].tt.id));
  return { orderId: p.order.id, ticketIds: p.tickets.map((x: any) => x.id), buyer };
}

export const ids = (xs: any[]) => xs.map((x) => x.id as string).sort();
export const evIds = (f: Tree, ks: Key[]) => ks.map((k) => f.ev[k].event.id as string).sort();

// ---- webhooks ----
export const hookUrl = () => `https://hooks.slack.com/services/T${uniq()}/B${uniq()}/${uniq()}`;
export const hooksPath = (orgId: string, id?: string) => `/orgs/${orgId}/webhooks${id ? `/${id}` : ''}`;
export const postHook = (token: string | undefined, orgId: string, events: string[] = ['order.paid']) =>
  api('POST', hooksPath(orgId), { token, body: { url: hookUrl(), events } });
export const getHooks = (token: string | undefined, orgId: string) => api('GET', hooksPath(orgId), { token });
export const delHook = (token: string | undefined, orgId: string, id: string) => api('DELETE', hooksPath(orgId, id), { token });
export const hookDeliveries = (token: string | undefined, orgId: string, id: string) => api('GET', `${hooksPath(orgId, id)}/deliveries`, { token });
export async function mkHook(token: string, orgId: string, events?: string[]): Promise<string> {
  const r = await postHook(token, orgId, events);
  expectStatus(r, 201);
  return r.body.webhook.id as string;
}
/** Webhook ids that got an outbox delivery row for the order.paid event of this order (checked via psql, no receiver needed). */
export const paidDeliveredTo = (orderId: string, type = 'order.paid'): string[] =>
  psql(`select w.id from webhook_deliveries d join webhooks w on w.id=d.webhook_id join webhook_events e on e.id=d.event_id
        where e.type='${type}' and e.data::text like '%${orderId}%' order by w.id`).split('\n').filter(Boolean);

// ---- misc ----
export const statuses = (rs: Res[]) => rs.map((r) => r.status);
export const expectAll = (rs: [string, Res][], status: number) => {
  for (const [name, r] of rs) assert.equal(r.status, status, `${name}: expected ${status}, got ${r.status} ${r.text.slice(0, 200)}`);
};
export { createEvent, createTicketType, publishEvent };
