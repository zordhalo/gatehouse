// Step 03 concurrency rows (T03-51 .. T03-60). Every test uses a fresh tenant and is rerunnable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, createEvent, createTicketType, expectStatus, fanOut, histogram, psql, publishedEvent, setupTenant, type Res,
} from '../helpers.ts';

type Tenant = Awaited<ReturnType<typeof setupTenant>>;
const publish = (t: Tenant, id: string) => api('POST', `/orgs/${t.org.id}/events/${id}/publish`, { token: t.owner.token });
const cancel = (t: Tenant, id: string) => api('POST', `/orgs/${t.org.id}/events/${id}/cancel`, { token: t.owner.token });
const patchEv = (t: Tenant, id: string, body: unknown) => api('PATCH', `/orgs/${t.org.id}/events/${id}`, { token: t.owner.token, body });
const addTT = (t: Tenant, id: string, name = 'GA') =>
  api('POST', `/orgs/${t.org.id}/events/${id}/ticket-types`, { token: t.owner.token, body: { name, price_cents: 100, quantity: 5 } });
const ok = (xs: PromiseSettledResult<Res>[]): Res[] => xs.map((x) => { assert.equal(x.status, 'fulfilled'); return (x as PromiseFulfilledResult<Res>).value; });
const noServerError = (xs: PromiseSettledResult<Res>[]) => ok(xs).forEach((r) => assert.ok(r.status < 500, `5xx: ${r.status} ${r.text.slice(0, 200)}`));
const getEv = async (t: Tenant, id: string) => (await api('GET', `/orgs/${t.org.id}/events/${id}`, { token: t.owner.token })).body;

// June dates only, so each zone has one fixed offset (minutes east of UTC).
const JUNE_OFFSET: Record<string, number> = { 'America/Toronto': -240, UTC: 0, 'Asia/Tokyo': 540, 'Asia/Kolkata': 330, 'Europe/Lisbon': 60, 'Australia/Sydney': 600 };
const toUtc = (local: string, tz: string) => new Date(Date.parse(`${local.length === 16 ? `${local}:00` : local}Z`) - JUNE_OFFSET[tz]! * 60_000).toISOString();

test('T03-51 20 parallel publishes of one draft are idempotent', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  await createTicketType(t.owner.token, t.org.id, e.id);
  const rs = ok(await fanOut(20, () => publish(t, e.id)));
  assert.deepEqual(histogram(rs), { '200': 20 });
  assert.equal(new Set(rs.map((r) => r.text)).size, 1, 'identical bodies');
  assert.equal(rs[0]!.body.event.status, 'published');
  assert.equal(psql(`select count(*) from events where id='${e.id}' and published_at is not null and status='published'`), '1');
});

test('T03-52 publish racing the first ticket type', async () => {
  const t = await setupTenant();
  for (let i = 0; i < 20; i++) {
    const e = await createEvent(t.owner.token, t.org.id);
    const [p, a] = ok(await fanOut(2, (k) => (k === 0 ? publish(t, e.id) : addTT(t, e.id))));
    assert.equal(a!.status, 201);
    assert.ok(p!.status === 200 || (p!.status === 409 && p!.body.error.code === 'no_ticket_types'), `round ${i}: ${p!.status}`);
    if (p!.status === 200) assert.ok(Number(psql(`select count(*) from ticket_types where event_id='${e.id}'`)) >= 1);
    expectStatus(await publish(t, e.id), 200);
  }
});

test('T03-53 20 parallel PATCHes with different field sets', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const zones = Object.keys(JUNE_OFFSET);
  const rs = ok(await fanOut(20, (i) => {
    const bodies: Record<string, unknown>[] = [
      { title: `t${i}` }, { description: `d${i}` }, { starts_at_local: `2027-06-01T0${i % 9}:00` },
      { ends_at_local: `2027-06-01T${10 + (i % 12)}:00` }, { timezone: zones[i % zones.length] },
    ];
    return patchEv(t, e.id, bodies[i % bodies.length]);
  }));
  for (const r of rs) assert.ok(r.status === 200 || r.status === 400, `status ${r.status} ${r.text.slice(0, 200)}`);
  const f = (await getEv(t, e.id)).event;
  assert.ok(Date.parse(f.ends_at) > Date.parse(f.starts_at), 'ends_at > starts_at');
  assert.equal(f.starts_at, toUtc(f.starts_at_local, f.timezone));
  assert.equal(f.ends_at, toUtc(f.ends_at_local, f.timezone));
});

test('T03-54 timezone PATCH vs starts_at_local PATCH leaves a consistent row', async () => {
  const t = await setupTenant();
  for (let i = 0; i < 20; i++) {
    const e = await createEvent(t.owner.token, t.org.id);
    const tz = ['UTC', 'Asia/Tokyo', 'Asia/Kolkata', 'Europe/Lisbon'][i % 4]!;
    noServerError(await fanOut(2, (k) => patchEv(t, e.id, k === 0 ? { timezone: tz } : { starts_at_local: `2027-06-01T0${1 + (i % 8)}:30` })));
    const f = (await getEv(t, e.id)).event;
    assert.equal(f.starts_at, toUtc(f.starts_at_local, f.timezone), `round ${i} start`);
    assert.equal(f.ends_at, toUtc(f.ends_at_local, f.timezone), `round ${i} end`);
  }
});

test('T03-55 10 parallel cancels: exactly one wins', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const rs = ok(await fanOut(10, () => cancel(t, e.id)));
  assert.deepEqual(histogram(rs), { '200': 1, '409:event_cancelled': 9 });
  assert.equal(psql(`select count(*) from events where id='${e.id}' and cancelled_at is not null and status='cancelled'`), '1');
});

test('T03-56 cancel racing ticket type creation', async () => {
  const t = await setupTenant();
  for (let i = 0; i < 20; i++) {
    const e = await createEvent(t.owner.token, t.org.id);
    const rs = ok(await fanOut(4, (k) => (k === 0 ? cancel(t, e.id) : addTT(t, e.id, `n${k}`))));
    assert.equal(rs[0]!.status, 200);
    for (const r of rs.slice(1)) assert.ok(r.status === 201 || (r.status === 409 && r.body.error.code === 'event_cancelled'), `round ${i}: ${r.status}`);
    const created = rs.slice(1).filter((r) => r.status === 201).length;
    assert.equal(Number(psql(`select count(*) from ticket_types where event_id='${e.id}'`)), created, `round ${i}: 201s match rows`);
    assert.equal((await addTT(t, e.id)).status, 409, 'nothing is created after the cancel committed');
  }
});

test('T03-57 cancel racing publish never ends published', async () => {
  const t = await setupTenant();
  for (let i = 0; i < 20; i++) {
    const e = await createEvent(t.owner.token, t.org.id);
    await createTicketType(t.owner.token, t.org.id, e.id);
    const [c, p] = ok(await fanOut(2, (k) => (k === 0 ? cancel(t, e.id) : publish(t, e.id))));
    assert.equal(c!.status, 200);
    assert.ok(p!.status === 200 || p!.status === 409, `publish ${p!.status}`);
    assert.equal((await getEv(t, e.id)).event.status, 'cancelled', `round ${i}`);
  }
});

test('T03-58 30 parallel ticket type creates all land', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const rs = ok(await fanOut(30, (i) => addTT(t, e.id, `tt${i}`)));
  assert.deepEqual(histogram(rs), { '201': 30 });
  assert.equal(new Set(rs.map((r) => r.body.ticket_type.id)).size, 30);
  assert.equal(psql(`select count(*) from ticket_types where event_id='${e.id}'`), '30');
  assert.equal((await getEv(t, e.id)).ticket_types.length, 30);
});

test('T03-59 20 parallel quantity PATCHes against sold=3', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const tt = await createTicketType(t.owner.token, t.org.id, e.id, { quantity: 30 });
  psql(`update ticket_types set sold=3 where id='${tt.id}'`);
  const rs = ok(await fanOut(20, (i) => api('PATCH', `/orgs/${t.org.id}/events/${e.id}/ticket-types/${tt.id}`, { token: t.owner.token, body: { quantity: i + 1 } })));
  rs.forEach((r, i) => {
    const q = i + 1;
    if (q < 3) assert.ok(r.status === 409 && r.body.error.code === 'quantity_below_sold', `q=${q}: ${r.status}`);
    else assert.equal(r.status, 200, `q=${q}: ${r.text.slice(0, 200)}`);
  });
  const [q, sold, held] = psql(`select quantity, sold, held from ticket_types where id='${tt.id}'`).split('|').map(Number) as [number, number, number];
  assert.ok(q >= 3 && sold + held <= q);
});

test('T03-60 public reads stay consistent during a write storm', async () => {
  const t = await setupTenant();
  const seed = await publishedEvent(t.owner.token, t.org.id);
  const writers = fanOut(30, async (i) => {
    const e = await createEvent(t.owner.token, t.org.id);
    await createTicketType(t.owner.token, t.org.id, e.id);
    if (i % 2 === 0) await publish(t, e.id);
    return i % 3 === 0 ? cancel(t, e.id) : publish(t, e.id);
  });
  const lists = fanOut(100, () => api('GET', `/events?org=${encodeURIComponent(t.org.slug)}&limit=5`));
  const details = fanOut(20, () => api('GET', `/events/${seed.event.id}`));
  const [l, d] = await Promise.all([lists, details, writers]);
  noServerError(l);
  noServerError(d);
  for (const r of ok(l)) {
    expectStatus(r, 200);
    const ids = r.body.items.map((e: any) => e.id);
    assert.equal(new Set(ids).size, ids.length, 'no duplicates in a page');
    for (const e of r.body.items) assert.equal(e.status, 'published');
    const ts = r.body.items.map((e: any) => e.created_at);
    assert.deepEqual(ts, [...ts].sort(), 'oldest first');
  }
  for (const r of ok(d)) expectStatus(r, 200);
});
