// Addendum B gate G4 major: parallel reads right after holds expire must all see them released (no reader observes a
// hold that another reader's sweep is releasing). Checked on public event detail `remaining` and the seat map.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api, buyTicket, expectStatus, psql, publishedEvent, register, setupTenant } from '../helpers.ts';

test('G4-M1 20 parallel event-detail reads after expiry all see the units released', async () => {
  for (let round = 0; round < 5; round++) {
    const t = await setupTenant();
    const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 500, quantity: 10, max_per_order: 10 });
    const b = await register();
    expectStatus(await buyTicket(b.token, event.id, [{ ticket_type_id: tt.id, quantity: 10 }]), 201);
    psql(`update orders set expires_at = clock_timestamp() - interval '1 second' where event_id = '${event.id}'`);
    const rs = await Promise.all(Array.from({ length: 20 }, () => api('GET', `/events/${event.id}`)));
    const remaining = rs.map((r) => r.body.ticket_types[0].remaining);
    assert.deepEqual(remaining, Array(20).fill(10), `round ${round}: ${remaining.join(',')}`);
  }
});

test('G4-M1 20 parallel seat-map reads after expiry show every seat available', async () => {
  const t = await setupTenant();
  const ev = await api('POST', `/orgs/${t.org.id}/events`, { token: t.owner.token, body: {
    title: 'Seats', timezone: 'America/Toronto', starts_at_local: '2030-06-01T10:00', ends_at_local: '2030-06-01T12:00' } });
  expectStatus(ev, 201);
  const tt = await api('POST', `/orgs/${t.org.id}/events/${ev.body.event.id}/ticket-types`, { token: t.owner.token,
    body: { name: 'Seated', price_cents: 500, seats: ['A1', 'A2', 'A3', 'A4'] } });
  expectStatus(tt, 201);
  expectStatus(await api('POST', `/orgs/${t.org.id}/events/${ev.body.event.id}/publish`, { token: t.owner.token }), 200);
  const b = await register();
  expectStatus(await api('POST', `/events/${ev.body.event.id}/orders`, { token: b.token, headers: { 'idempotency-key': 'k1' },
    body: { items: [{ ticket_type_id: tt.body.ticket_type.id, seats: ['A1', 'A2', 'A3', 'A4'] }] } }), 201);
  psql(`update orders set expires_at = clock_timestamp() - interval '1 second' where event_id = '${ev.body.event.id}'`);
  const rs = await Promise.all(Array.from({ length: 20 }, () => api('GET', `/events/${ev.body.event.id}/ticket-types/${tt.body.ticket_type.id}/seats`)));
  for (const r of rs) {
    expectStatus(r, 200);
    assert.deepEqual(r.body.items.map((x: any) => x.status), ['available', 'available', 'available', 'available']);
  }
});
