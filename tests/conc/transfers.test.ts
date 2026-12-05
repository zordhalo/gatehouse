// Addendum B transfer races [C]: transfer vs check-in, vs refund, vs another transfer. 20 rounds each, fresh tenant per test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fanOut, histogram, newEmail, orgInvariants, psql, refund, type Res } from '../helpers.ts';
import { checkIn } from '../checkin-helpers.ts';
import { noServerError, settled, ticketDb, transfer, transferFixture } from '../seats-transfers-helpers.ts';

const clean = (orgId: string) => assert.deepEqual(orgInvariants(orgId), [], 'check-invariants.sql reports violations for this org');
const ROUNDS = 20;
const code = (r: Res) => r.body?.error?.code as string | undefined;

test('ADD-2.C.7 transfer vs check-in with the old code: checked in + 409 ticket_checked_in, or transferred + check-in 404 (20 rounds)', async () => {
  const f = await transferFixture(ROUNDS);
  const rs = settled(await fanOut(ROUNDS * 2, (i) => i < ROUNDS
    ? transfer(f.buyer.token, f.tickets[i]!.id, newEmail())
    : checkIn(f.t.staff.token, f.t.org.id, f.event.id, f.tickets[i - ROUNDS]!.code)));
  noServerError(rs);
  let won = 0;
  let moved = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const tr = rs[i]!;
    const ci = rs[i + ROUNDS]!;
    const [status, , count] = ticketDb(f.tickets[i]!.id).split('|');
    if (status === 'checked_in') {
      won++;
      assert.equal(ci.status, 200, `round ${i}: check-in must have won`);
      assert.equal(tr.status, 409); assert.equal(code(tr), 'ticket_checked_in');
      assert.equal(count, '0');
    } else {
      moved++;
      assert.equal(status, 'valid', `round ${i} ended ${status}`);
      assert.equal(tr.status, 200, `round ${i}: transfer must have won`);
      assert.equal(ci.status, 404, `round ${i}: old code is unknown after a transfer`);
      assert.equal(count, '1');
    }
  }
  assert.equal(won + moved, ROUNDS);
  clean(f.t.org.id);
});

test('ADD-2.C.8 transfer vs refund: void + 409 ticket_void, or transferred and then refunded (20 rounds)', async () => {
  const f = await transferFixture(ROUNDS);
  const rs = settled(await fanOut(ROUNDS * 2, (i) => i < ROUNDS
    ? transfer(f.buyer.token, f.tickets[i]!.id, newEmail())
    : refund(f.t.owner.token, f.t.org.id, f.order.id, [f.tickets[i - ROUNDS]!.id])));
  noServerError(rs);
  for (let i = 0; i < ROUNDS; i++) {
    const tr = rs[i]!;
    const rf = rs[i + ROUNDS]!;
    const [status, , count] = ticketDb(f.tickets[i]!.id).split('|');
    assert.equal(rf.status, 201, `round ${i}: the refund always succeeds: ${rf.text.slice(0, 200)}`);
    assert.equal(status, 'void', `round ${i}: ticket ends void`);
    if (tr.status === 200) assert.equal(count, '1', `round ${i}: transferred then refunded`);
    else { assert.equal(tr.status, 409); assert.equal(code(tr), 'ticket_void'); assert.equal(count, '0'); }
  }
  clean(f.t.org.id);
});

test('ADD-2.C.9 two transfers of the same ticket: exactly one 200, the other 404 (20 rounds)', async () => {
  const f = await transferFixture(ROUNDS);
  const rs = settled(await fanOut(ROUNDS * 2, (i) => transfer(f.buyer.token, f.tickets[i % ROUNDS]!.id, newEmail())));
  noServerError(rs);
  for (let i = 0; i < ROUNDS; i++) {
    assert.deepEqual(histogram([rs[i]!, rs[i + ROUNDS]!]), { '200': 1, '404:not_found': 1 }, `round ${i}`);
    assert.equal(ticketDb(f.tickets[i]!.id).split('|')[2], '1');
  }
  clean(f.t.org.id);
});

test('ADD-2.C.10 one holder fires 10 transfers of one ticket at once: one winner, nine 404, count 1', async () => {
  const f = await transferFixture(1);
  const rs = settled(await fanOut(10, () => transfer(f.buyer.token, f.tickets[0]!.id, newEmail())));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '200': 1, '404:not_found': 9 });
  assert.equal(ticketDb(f.tickets[0]!.id).split('|')[2], '1');
  assert.equal(psql(`select count(*) from tickets where code='${rs.find((r) => r.status === 200)!.body.ticket.code}'`), '1');
  clean(f.t.org.id);
});

test('ADD-2.C.11 transfer vs check-in with the NEW code is impossible to learn early: old code racing a transfer chain never double-spends', async () => {
  const f = await transferFixture(1);
  const k = f.tickets[0]!;
  // 15 check-ins with the old code race one transfer: at most one request succeeds in total.
  const rs = settled(await fanOut(16, (i) => i === 0
    ? transfer(f.buyer.token, k.id, newEmail())
    : checkIn(f.t.staff.token, f.t.org.id, f.event.id, k.code)));
  noServerError(rs);
  const okCheckins = rs.slice(1).filter((r) => r.status === 200).length;
  const [status] = ticketDb(k.id).split('|');
  if (status === 'checked_in') {
    assert.equal(okCheckins, 1);
    assert.equal(code(rs[0]!), 'ticket_checked_in');
  } else {
    assert.equal(okCheckins, 0);
    assert.equal(rs[0]!.status, 200);
    assert.ok(rs.slice(1).every((r) => r.status === 404));
  }
  clean(f.t.org.id);
});
