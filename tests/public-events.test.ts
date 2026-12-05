// Step 03 black-box rows: public routes GET /api/events and GET /api/events/:id (T03-43 .. T03-50).
// The DB may hold events from other runs, so lists are always filtered with ?org=<fresh slug> or searched by id.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, createEvent, createTicketType, expectError, expectStatus, listAll, publishedEvent, setupTenant,
} from './helpers.ts';

const EVENT_KEYS = ['cover_url', 'created_at', 'description', 'ends_at', 'ends_at_local', 'id', 'org_id', 'starts_at', 'starts_at_local', 'status', 'tax_rate_bps', 'team_id', 'timezone', 'title', 'updated_at']; // + Addendum B fields // team_id: Addendum A
const TT_KEYS = ['created_at', 'event_id', 'fee_cents', 'id', 'max_per_order', 'name', 'price_cents', 'quantity', 'remaining', 'sales_end', 'sales_start', 'seated']; // + Addendum B fields
type Tenant = Awaited<ReturnType<typeof setupTenant>>;
const cancel = (t: Tenant, id: string) => api('POST', `/orgs/${t.org.id}/events/${id}/cancel`, { token: t.owner.token });
const byOrg = (slug: string, extra = '') => `/events?org=${encodeURIComponent(slug)}${extra}`;

test('T03-43 public list shows only published events', async () => {
  const t = await setupTenant();
  const draft = await createEvent(t.owner.token, t.org.id, { title: 'draft' });
  const pub = await publishedEvent(t.owner.token, t.org.id, {}, { title: 'pub' });
  const can = await publishedEvent(t.owner.token, t.org.id, {}, { title: 'can' });
  expectStatus(await cancel(t, can.event.id), 200);
  const r = await api('GET', byOrg(t.org.slug));
  expectStatus(r, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['items', 'next_cursor']);
  assert.deepEqual(r.body.items.map((e: any) => e.id), [pub.event.id]);
  assert.deepEqual(Object.keys(r.body.items[0]).sort(), EVENT_KEYS);
  assert.equal(r.body.items[0].status, 'published');
  // the unfiltered list must not leak the draft or the cancelled event either
  const all = await listAll('/events');
  assert.ok(all.some((e) => e.id === pub.event.id));
  assert.ok(!all.some((e) => e.id === draft.id || e.id === can.event.id));
});

test('T03-44 Authorization header is ignored on public routes', async () => {
  const t = await setupTenant();
  await createEvent(t.owner.token, t.org.id, { title: 'draft' });
  const pub = await publishedEvent(t.owner.token, t.org.id);
  const variants: Record<string, string>[] = [{}, { authorization: 'garbage' }, { authorization: 'Bearer not.a.token' }, { authorization: `Bearer ${t.owner.token}` }];
  const bodies: string[] = [];
  for (const headers of variants) {
    const r = await api('GET', byOrg(t.org.slug), { headers });
    expectStatus(r, 200);
    assert.deepEqual(r.body.items.map((e: any) => e.id), [pub.event.id]);
    bodies.push(r.text);
  }
  assert.equal(new Set(bodies).size, 1, 'identical responses');
  expectStatus(await api('GET', `/events/${pub.event.id}`, { headers: { authorization: 'garbage' } }), 200);
});

test('T03-45 ?org= filter and malformed slugs', async () => {
  const a = await setupTenant();
  const b = await setupTenant();
  const draftsOnly = await setupTenant();
  const ea = await publishedEvent(a.owner.token, a.org.id);
  const eb = await publishedEvent(b.owner.token, b.org.id);
  await publishedEvent(b.owner.token, b.org.id);
  await createEvent(draftsOnly.owner.token, draftsOnly.org.id);
  const ids = async (path: string): Promise<string[]> => {
    const r = await api('GET', path);
    expectStatus(r, 200);
    return r.body.items.map((e: any) => e.id);
  };
  assert.deepEqual(await ids(byOrg(a.org.slug)), [ea.event.id]);
  const bIds = await ids(byOrg(b.org.slug));
  assert.equal(bIds.length, 2);
  assert.ok(bIds.includes(eb.event.id));
  const junk = ['org=', `org=no-such-org-${'z'.repeat(8)}`, `org=${a.org.slug.toUpperCase()}`, `org=${'a'.repeat(41)}`, 'org=%00', `org=${encodeURIComponent("a' OR '1'='1")}`, 'org=%25', 'org=..%2F'];
  for (const q of junk) {
    const r = await api('GET', `/events?${q}`);
    expectStatus(r, 200);
    assert.deepEqual(r.body, { items: [], next_cursor: null }, q);
  }
  assert.deepEqual(await ids(byOrg(draftsOnly.org.slug)), []);
  expectError(await api('GET', `/events?org=${a.org.slug}&org=${b.org.slug}`), 400, 'validation_error');
  const page = await api('GET', '/events?limit=1');
  expectStatus(page, 200);
  assert.ok(page.body.next_cursor, 'need a cursor from the unfiltered list');
  expectError(await api('GET', `${byOrg(a.org.slug)}&cursor=${encodeURIComponent(page.body.next_cursor)}`), 400, 'validation_error');
});

async function publishMany(t: Tenant, n: number, title: string): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i += 10) {
    const part = await Promise.all(Array.from({ length: Math.min(10, n - i) }, () => publishedEvent(t.owner.token, t.org.id, {}, { title })));
    ids.push(...part.map((p) => p.event.id));
  }
  return ids;
}

test('T03-46 pagination of the public list (55 events, not 120)', async () => {
  const t = await setupTenant();
  const created = await publishMany(t, 55, 'bulk');
  const first = await api('GET', byOrg(t.org.slug));
  expectStatus(first, 200);
  assert.equal(first.body.items.length, 50, 'default limit 50');
  assert.ok(first.body.next_cursor);
  const walk = await listAll(byOrg(t.org.slug), undefined, 100);
  assert.equal(walk.length, 55);
  assert.deepEqual(new Set(walk.map((e) => e.id)), new Set(created));
  const ts = walk.map((e) => e.created_at);
  assert.deepEqual(ts, [...ts].sort(), 'oldest first');
  const big = await api('GET', byOrg(t.org.slug, '&limit=101'));
  expectStatus(big, 200);
  assert.equal(big.body.items.length, 55);
  const one = await listAll(byOrg(t.org.slug), undefined, 1);
  assert.deepEqual(one.map((e) => e.id), walk.map((e) => e.id));
  for (const l of ['0', '-1', 'abc', '1.5']) expectError(await api('GET', byOrg(t.org.slug, `&limit=${l}`)), 400, 'validation_error');
  // events published mid-walk show up at the end; nothing is skipped or repeated
  const t2 = await setupTenant();
  const initial = await publishMany(t2, 6, 'walk');
  const p1 = await api('GET', byOrg(t2.org.slug, '&limit=4'));
  expectStatus(p1, 200);
  assert.equal(p1.body.items.length, 4);
  const extra = await publishMany(t2, 3, 'late');
  const seen: string[] = p1.body.items.map((e: any) => e.id);
  let cursor: string | null = p1.body.next_cursor;
  while (cursor) {
    const r = await api('GET', byOrg(t2.org.slug, `&limit=4&cursor=${encodeURIComponent(cursor)}`));
    expectStatus(r, 200);
    seen.push(...r.body.items.map((e: any) => e.id));
    cursor = r.body.next_cursor;
  }
  assert.equal(new Set(seen).size, seen.length, 'no duplicates');
  assert.deepEqual(new Set(seen), new Set([...initial, ...extra]));
  assert.deepEqual(seen.slice(0, 6).sort(), [...initial].sort(), 'initial events come before the late ones');
});

test('T03-47 public detail: published only, identical 404s', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id);
  const draft = await createEvent(t.owner.token, t.org.id);
  await createTicketType(t.owner.token, t.org.id, draft.id);
  const can = await publishedEvent(t.owner.token, t.org.id);
  expectStatus(await cancel(t, can.event.id), 200);
  const ok = await api('GET', `/events/${event.id}`);
  expectStatus(ok, 200);
  assert.deepEqual(Object.keys(ok.body).sort(), ['event', 'ticket_types']);
  assert.equal(ok.body.event.id, event.id);
  assert.deepEqual(ok.body.ticket_types.map((x: any) => x.id), [tt.id]);
  const bodies = new Set<string>();
  for (const id of [draft.id, can.event.id, `evt_${'0'.repeat(32)}`, '..%2F', '%00', 'x'.repeat(300), 'evt_abc']) {
    const r = await api('GET', `/events/${id}`);
    expectError(r, 404, 'not_found');
    bodies.add(r.text);
  }
  assert.equal(bodies.size, 1, 'identical 404 bodies');
});

test('T03-48 public payload whitelist', async () => {
  const t = await setupTenant();
  const { event } = await publishedEvent(t.owner.token, t.org.id, { name: 'Early bird' });
  const list = await api('GET', byOrg(t.org.slug));
  const det = await api('GET', `/events/${event.id}`);
  expectStatus(list, 200);
  expectStatus(det, 200);
  assert.deepEqual(Object.keys(list.body.items[0]).sort(), EVENT_KEYS);
  assert.deepEqual(Object.keys(det.body.event).sort(), EVENT_KEYS);
  assert.deepEqual(Object.keys(det.body.ticket_types[0]).sort(), TT_KEYS);
  const banned = ['email', 'password', 'member', 'published_at', 'cancelled_at', 'has_cover', '"seq"', '"sold"', '"held"', t.owner.email, t.staff.email];
  for (const text of [list.text, det.text]) for (const bad of banned) assert.ok(!text.includes(bad), `public payload leaks ${bad}`);
});

test('T03-49 publish makes an event appear, cancel removes it', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  await createTicketType(t.owner.token, t.org.id, e.id);
  expectError(await api('GET', `/events/${e.id}`), 404, 'not_found');
  assert.deepEqual((await api('GET', byOrg(t.org.slug))).body.items, []);
  expectStatus(await api('POST', `/orgs/${t.org.id}/events/${e.id}/publish`, { token: t.owner.token }), 200);
  expectStatus(await api('GET', `/events/${e.id}`), 200);
  assert.deepEqual((await api('GET', byOrg(t.org.slug))).body.items.map((x: any) => x.id), [e.id]);
  expectStatus(await cancel(t, e.id), 200);
  expectError(await api('GET', `/events/${e.id}`), 404, 'not_found');
  assert.deepEqual((await api('GET', byOrg(t.org.slug))).body.items, []);
});

test('T03-50 query noise never breaks public routes', async () => {
  const t = await setupTenant();
  const e = await publishedEvent(t.owner.token, t.org.id);
  const r1 = await api('GET', `${byOrg(t.org.slug)}&limit=2&foo=bar`);
  expectStatus(r1, 200);
  assert.deepEqual(r1.body.items.map((x: any) => x.id), [e.event.id]);
  expectStatus(await api('GET', `/events/${e.event.id}?foo=bar&x=1`), 200);
  const noVal = await api('GET', '/events?org');
  expectStatus(noVal, 200);
  assert.deepEqual(noVal.body.items, []);
  const long = await api('GET', `/events?foo=${'a'.repeat(8 * 1024)}`);
  assert.ok(long.status < 500, `long query status ${long.status}`);
  if (long.status >= 400) assert.ok(long.body?.error?.code, 'envelope on rejection');
  expectError(await api('GET', `${byOrg(t.org.slug)}&limit=1&limit=2`), 400, 'validation_error');
});
