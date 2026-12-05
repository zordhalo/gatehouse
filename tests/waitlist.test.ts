// Step 06 rows T06-01..15: join, leave, me, positions, access. Fresh tenant per test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, buyTicket, cancelEvent, createEvent, createTicketType, expectError, expectStatus, psql, publishedEvent, register, setupTenant,
} from './helpers.ts';
import {
  join, joinMany, leave, line, me, posOf, positions, remaining, soldOutTt, startEventInPast, users, waitlistRows,
} from './waitlist-helpers.ts';

test('T06-01 join a sold-out type: positions 1 then 2', async () => {
  const f = await soldOutTt(2);
  const [a, b] = await users(2);
  const r1 = await join(a!.token, f.event.id, f.tt.id);
  expectStatus(r1, 201);
  assert.deepEqual(r1.body, { position: 1 });
  const r2 = await join(b!.token, f.event.id, f.tt.id);
  expectStatus(r2, 201);
  assert.deepEqual(r2.body, { position: 2 });
});

test('T06-02 sold out via paid orders, pending orders and import tickets: join works in all three', async () => {
  for (const mode of ['paid', 'pending'] as const) {
    const f = await soldOutTt(2, { mode });
    const u = await register();
    expectStatus(await join(u.token, f.event.id, f.tt.id), 201);
  }
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 1, price_cents: 500 });
  psql(`insert into tickets(event_id, ticket_type_id, holder_email, source) values ('${event.id}', '${tt.id}', 'import@test.example', 'import')`);
  psql(`update ticket_types set sold = sold + 1 where id='${tt.id}'`);
  assert.equal(await remaining(event.id, tt.id), 0);
  const u = await register();
  expectStatus(await join(u.token, event.id, tt.id), 201);
});

test('T06-03 join while remaining > 0 is 409 not_sold_out', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 3 });
  const u = await register();
  expectError(await join(u.token, event.id, tt.id), 409, 'not_sold_out');
  const b = await register();
  expectStatus(await buyTicket(b.token, event.id, line(tt.id, 2)), 201);
  expectError(await join(u.token, event.id, tt.id), 409, 'not_sold_out'); // 1 left
  assert.equal(waitlistRows(tt.id), 0);
});

test('T06-04 join twice: 409 already_on_waitlist, position unchanged', async () => {
  const f = await soldOutTt(1);
  const [a, b] = await joinMany(f.event.id, f.tt.id, 2);
  expectError(await join(a!.token, f.event.id, f.tt.id), 409, 'already_on_waitlist');
  expectError(await join(b!.token, f.event.id, f.tt.id), 409, 'already_on_waitlist');
  assert.deepEqual(await positions([a!, b!], f.event.id, f.tt.id), [1, 2]);
  assert.equal(waitlistRows(f.tt.id), 2);
});

test('T06-05 draft, cancelled, unknown, foreign and malformed ids: 404 not_found with one body', async () => {
  const f = await soldOutTt(1);
  const t = f.t;
  const u = await register();
  const draft = await createEvent(t.owner.token, t.org.id);
  const draftTt = await createTicketType(t.owner.token, t.org.id, draft.id, { quantity: 1 });
  const { event: cancelled, tt: cTt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 1 });
  expectStatus(await cancelEvent(t.owner.token, t.org.id, cancelled.id), 200);
  const { event: sameOrgOther, tt: otherTt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 1 });
  const t2 = await setupTenant();
  const { event: foreign, tt: foreignTt } = await publishedEvent(t2.owner.token, t2.org.id, { quantity: 1 });
  const ghost = 'evt_' + '0'.repeat(32), ghostTt = 'tt_' + '0'.repeat(32);
  const cases: [string, string][] = [
    [draft.id, draftTt.id], [cancelled.id, cTt.id], [ghost, ghostTt], [f.event.id, ghostTt], [ghost, f.tt.id],
    [f.event.id, otherTt.id], [sameOrgOther.id, f.tt.id], [f.event.id, foreignTt.id], [foreign.id, f.tt.id],
    ['x', 'y'], ['%20', '%20'], [f.event.id, 'not-an-id'], ['..', '..'], ['1; drop table events', f.tt.id],
  ];
  const bodies = new Set<string>();
  for (const [e, tid] of cases) {
    for (const call of [join, leave, me]) {
      const r = await call(u.token, e, tid);
      expectError(r, 404, 'not_found');
      bodies.add(r.text);
    }
  }
  assert.equal(bodies.size, 1, 'every 404 has the same body');
});

test('T06-06 started event, sales_end past, sales_start future: 409 sales_closed, beats not_sold_out', async () => {
  const u = await register();
  // sold out, then each way of closing sales
  for (const close of ['started', 'sales_end', 'sales_start'] as const) {
    const f = await soldOutTt(1);
    if (close === 'started') startEventInPast(f.event.id);
    if (close === 'sales_end') psql(`update ticket_types set sales_end = now() - interval '1 minute' where id='${f.tt.id}'`);
    if (close === 'sales_start') psql(`update ticket_types set sales_start = now() + interval '1 hour' where id='${f.tt.id}'`);
    expectError(await join(u.token, f.event.id, f.tt.id), 409, 'sales_closed');
  }
  // not sold out and closed: sales_closed wins over not_sold_out
  for (const close of ['started', 'sales_end', 'sales_start'] as const) {
    const t = await setupTenant();
    const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 5 });
    if (close === 'started') startEventInPast(event.id);
    if (close === 'sales_end') psql(`update ticket_types set sales_end = now() - interval '1 minute' where id='${tt.id}'`);
    if (close === 'sales_start') psql(`update ticket_types set sales_start = now() + interval '1 hour' where id='${tt.id}'`);
    expectError(await join(u.token, event.id, tt.id), 409, 'sales_closed');
  }
});

test('T06-07 no / bad / logged-out token: 401 outranks 404 on every route', async () => {
  const f = await soldOutTt(1);
  const u = await register();
  expectStatus(await api('POST', '/auth/logout', { token: u.token }), 204);
  const ghost = 'evt_' + '0'.repeat(32), ghostTt = 'tt_' + '0'.repeat(32);
  for (const [e, tid] of [[f.event.id, f.tt.id], [ghost, ghostTt], ['x', 'y']] as const) {
    for (const call of [join, leave, me]) {
      for (const token of [undefined, 'garbage', u.token]) expectError(await call(token, e, tid), 401, 'unauthenticated');
    }
  }
  const r = await api('POST', `/events/${f.event.id}/ticket-types/${f.tt.id}/waitlist`, { headers: { authorization: 'Basic abc' } });
  expectError(r, 401, 'unauthenticated');
  assert.equal(waitlistRows(f.tt.id), 0);
});

test('T06-08 positions shift when someone leaves', async () => {
  const f = await soldOutTt(1);
  const [a, b, c] = await joinMany(f.event.id, f.tt.id, 3);
  expectStatus(await leave(a!.token, f.event.id, f.tt.id), 204);
  assert.deepEqual(await positions([a!, b!, c!], f.event.id, f.tt.id), [null, 1, 2]);
  expectStatus(await leave(b!.token, f.event.id, f.tt.id), 204);
  assert.deepEqual(await positions([a!, b!, c!], f.event.id, f.tt.id), [null, null, 1]);
});

test('T06-09 leave: 204, again 404, never joined 404, rejoin lands last', async () => {
  const f = await soldOutTt(1);
  const [a, b, c] = await joinMany(f.event.id, f.tt.id, 3);
  const l = await leave(a!.token, f.event.id, f.tt.id);
  expectStatus(l, 204);
  assert.equal(l.text, '');
  expectError(await leave(a!.token, f.event.id, f.tt.id), 404, 'not_found');
  const stranger = await register();
  expectError(await leave(stranger.token, f.event.id, f.tt.id), 404, 'not_found');
  const re = await join(a!.token, f.event.id, f.tt.id);
  expectStatus(re, 201);
  assert.deepEqual(re.body, { position: 3 });
  assert.deepEqual(await positions([b!, c!, a!], f.event.id, f.tt.id), [1, 2, 3]);
});

test('T06-10 me: on list 200 {position}, off list 404', async () => {
  const f = await soldOutTt(1);
  const [a] = await joinMany(f.event.id, f.tt.id, 1);
  const r = await me(a!.token, f.event.id, f.tt.id);
  expectStatus(r, 200);
  assert.deepEqual(r.body, { position: 1 });
  expectError(await me((await register()).token, f.event.id, f.tt.id), 404, 'not_found');
  expectStatus(await leave(a!.token, f.event.id, f.tt.id), 204);
  expectError(await me(a!.token, f.event.id, f.tt.id), 404, 'not_found');
});

test('T06-11 same user on two ticket types of one event: independent positions', async () => {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const A = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'A', quantity: 1 });
  const B = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'B', quantity: 1 });
  expectStatus(await api('POST', `/orgs/${t.org.id}/events/${event.id}/publish`, { token: t.owner.token }), 200);
  const [b1, b2, u, v] = await users(4);
  expectStatus(await buyTicket(b1!.token, event.id, line(A.id)), 201);
  expectStatus(await buyTicket(b2!.token, event.id, line(B.id)), 201);
  expectStatus(await join(v!.token, event.id, B.id), 201); // v is first on B
  expectStatus(await join(u!.token, event.id, A.id), 201);
  const rb = await join(u!.token, event.id, B.id);
  expectStatus(rb, 201);
  assert.deepEqual(rb.body, { position: 2 });
  assert.equal(await posOf(u!, event.id, A.id), 1);
  assert.equal(await posOf(u!, event.id, B.id), 2);
  expectStatus(await leave(u!.token, event.id, A.id), 204);
  assert.equal(await posOf(u!, event.id, B.id), 2, 'leaving A does not touch B');
});

test('T06-12 a user holding their own pending or paid order of the type may join', async () => {
  const f = await soldOutTt(2, { mode: 'paid' });
  expectStatus(await join(f.buyers[0]!.token, f.event.id, f.tt.id), 201);
  const g = await soldOutTt(2, { mode: 'pending' });
  expectStatus(await join(g.buyers[0]!.token, g.event.id, g.tt.id), 201);
});

test('T06-13 body is ignored: empty JSON, junk, no content type', async () => {
  const f = await soldOutTt(1);
  const [a, b, c, d] = await users(4);
  const r1 = await join(a!.token, f.event.id, f.tt.id, { raw: '', contentType: 'application/json' });
  expectStatus(r1, 201);
  assert.deepEqual(r1.body, { position: 1 });
  expectStatus(await join(b!.token, f.event.id, f.tt.id, { raw: 'not json {{', contentType: 'application/json' }), 201);
  expectStatus(await join(c!.token, f.event.id, f.tt.id), 201);
  expectStatus(await join(d!.token, f.event.id, f.tt.id, { body: { position: 1, user_id: a!.user.id } }), 201);
  assert.deepEqual(await positions([a!, b!, c!, d!], f.event.id, f.tt.id), [1, 2, 3, 4]);
});

test('T06-14 caller scoping: user_id query ignored, positions are per caller', async () => {
  const f = await soldOutTt(1);
  const [a, b] = await joinMany(f.event.id, f.tt.id, 2);
  const stranger = await register();
  const spoofMe = await me(stranger.token, f.event.id, f.tt.id, `?user_id=${a!.user.id}`);
  expectError(spoofMe, 404, 'not_found');
  const spoofLeave = await leave(stranger.token, f.event.id, f.tt.id, `?user_id=${a!.user.id}`);
  expectError(spoofLeave, 404, 'not_found');
  const asB = await me(b!.token, f.event.id, f.tt.id, `?user_id=${a!.user.id}`);
  assert.deepEqual(asB.body, { position: 2 });
  assert.deepEqual(await positions([a!, b!], f.event.id, f.tt.id), [1, 2], 'nobody was removed');
});

test('T06-15 IDOR sweep: another tenant\'s token with this tenant\'s ids has no access to anything private', async () => {
  const f = await soldOutTt(1);
  const [a] = await joinMany(f.event.id, f.tt.id, 1);
  const t2 = await setupTenant();
  for (const tok of [t2.owner.token, t2.staff.token, t2.outsider.token, f.t.outsider.token]) {
    expectError(await me(tok, f.event.id, f.tt.id), 404, 'not_found');
    expectError(await leave(tok, f.event.id, f.tt.id), 404, 'not_found');
  }
  assert.equal(await posOf(a!, f.event.id, f.tt.id), 1, 'a was never touched');
  // draft event of tenant A: tenant B (and A's own staff, being just a user here) get 404 on every route
  const draft = await createEvent(f.t.owner.token, f.t.org.id);
  const dtt = await createTicketType(f.t.owner.token, f.t.org.id, draft.id, { quantity: 1 });
  for (const tok of [t2.owner.token, f.t.owner.token]) for (const call of [join, leave, me]) expectError(await call(tok, draft.id, dtt.id), 404, 'not_found');
  // the waitlist never leaks through ticket-type reads
  const g = await api('GET', `/events/${f.event.id}`, { token: t2.owner.token });
  assert.ok(!JSON.stringify(g.body).includes(a!.user.id));
});
