// Step 07 concurrency rows T07-47..51 (T07-52 needs a stack restart and is skipped). Fresh tenant per test, <=100 in flight.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buyTicket, cancelEvent, expectStatus, fanOut, histogram, orgInvariants, paidOrder, psql, publishedEvent, register, setupTenant,
  type Res,
} from '../helpers.ts';
import { HEADER, checkIn, counters, csvRows, exportCsv, getCover, importCsv, jpeg, line, makeCsv, parseCsv, png, putCover, sameBytes } from '../checkin-helpers.ts';

const settled = (xs: PromiseSettledResult<Res>[]): Res[] => xs.map((x) => { assert.equal(x.status, 'fulfilled', 'request rejected'); return (x as PromiseFulfilledResult<Res>).value; });
const noServerError = (rs: Res[]) => rs.forEach((r) => assert.ok(r.status < 500, `5xx: ${r.status} ${r.text.slice(0, 200)}`));
const clean = (orgId: string) => assert.deepEqual(orgInvariants(orgId), [], 'check-invariants.sql reports violations for this org');
const tickets = (eventId: string, where = 'true') => Number(psql(`select count(*) from tickets where event_id='${eventId}' and ${where}`));

async function fixture(quantity: number, price = 0) {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { price_cents: price, quantity, max_per_order: 50 });
  return { t, event, tt };
}
const imp = (f: Awaited<ReturnType<typeof fixture>>, n: number, prefix: string) =>
  importCsv(f.t.owner.token, f.t.org.id, f.event.id, makeCsv([HEADER, ...csvRows(f.tt.name, n, prefix)]));

test('T07-47 import of 5 rows vs 5 buyers racing for the last 5 units: never oversold, import never partial', async () => {
  const f = await fixture(5);
  const buyers = await Promise.all([1, 2, 3, 4, 5].map(() => register()));
  const rs = settled(await fanOut(6, (i) => i === 5 ? imp(f, 5, 'race') : buyTicket(buyers[i]!.token, f.event.id, line(f.tt.id, 1))));
  noServerError(rs);
  const [sold, held] = counters(f.tt.id).split(',').map(Number);
  assert.ok(sold! + held! <= 5, `sold ${sold} + held ${held} exceeds quantity 5`);
  assert.ok(tickets(f.event.id, "status <> 'void'") <= 5, 'more live tickets than quantity');
  const importResult = rs[5]!;
  const imported = tickets(f.event.id, "source = 'import'");
  if (importResult.status === 200) {
    assert.equal(importResult.body.imported, 5);
    assert.equal(imported, 5);
    assert.equal(rs.slice(0, 5).filter((r) => r.status === 201).length, 0, 'buyers cannot also win when the import took all 5');
  } else {
    assert.equal(importResult.status, 409);
    assert.equal(importResult.body.error.code, 'sold_out');
    assert.equal(imported, 0, 'a refused import creates nothing');
  }
  clean(f.t.org.id);
});

test('T07-48 two simultaneous 3-row imports with 5 remaining: exactly one wins, sold +3', async () => {
  const f = await fixture(5);
  const rs = settled(await fanOut(2, (i) => imp(f, 3, `two${i}`)));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '200': 1, '409:sold_out': 1 });
  assert.equal(counters(f.tt.id), '3,0');
  assert.equal(tickets(f.event.id), 3);
  clean(f.t.org.id);
});

test('T07-49 10 imports racing an event cancel: each 200 or event_cancelled, no live ticket afterwards', async () => {
  const f = await fixture(100);
  const rs = settled(await fanOut(11, (i) => i === 10 ? cancelEvent(f.t.owner.token, f.t.org.id, f.event.id) : imp(f, 3, `cx${i}`)));
  noServerError(rs);
  expectStatus(rs[10]!, 200);
  const h = histogram(rs.slice(0, 10));
  assert.equal((h['200'] ?? 0) + (h['409:event_cancelled'] ?? 0), 10, JSON.stringify(h));
  assert.equal(tickets(f.event.id, "status <> 'void'"), 0, 'a live ticket survived on a cancelled event');
  assert.equal(tickets(f.event.id), (h['200'] ?? 0) * 3, 'imports that returned 200 produced their rows');
  clean(f.t.org.id);
});

test('T07-50 10 concurrent cover PUTs: all 200, the stored cover is exactly one of them', async () => {
  const f = await fixture(10);
  const images = Array.from({ length: 10 }, (_, i) => (i % 2 ? jpeg(1000 + i * 37) : png(1000 + i * 37)));
  const rs = settled(await fanOut(10, (i) => putCover(f.t.owner.token, f.t.org.id, f.event.id, { bytes: images[i]!, filename: `c${i}.bin`, type: 'image/png' })));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '200': 10 });
  const g = await getCover(f.event.id);
  assert.equal(g.status, 200);
  assert.equal(images.filter((img) => sameBytes(img, g.bytes)).length, 1, 'served bytes equal exactly one upload');
  assert.equal(g.headers.get('content-type'), g.bytes[0] === 0xff ? 'image/jpeg' : 'image/png');
  assert.equal(psql(`select count(*) from event_covers where event_id='${f.event.id}'`), '1');
  clean(f.t.org.id);
});

test('T07-51 5 exports while 20 check-ins run: every export parses and has every ticket, complete rows', async () => {
  const f = await fixture(40);
  const buyer = await register();
  const paid = await paidOrder(buyer.token, f.event.id, line(f.tt.id, 20));
  const rs = settled(await fanOut(25, (i) => i < 20
    ? checkIn(f.t.staff.token, f.t.org.id, f.event.id, paid.tickets[i].code)
    : exportCsv(f.t.owner.token, f.t.org.id, f.event.id)));
  noServerError(rs);
  assert.deepEqual(histogram(rs.slice(0, 20)), { '200': 20 });
  for (const r of rs.slice(20)) {
    expectStatus(r, 200);
    const rows = parseCsv(r.text);
    assert.equal(rows.length - 1, 20, 'row count equals ticket count');
    for (const row of rows) assert.equal(row.length, 7, `incomplete row: ${JSON.stringify(row)}`);
    for (const row of rows.slice(1)) assert.ok(['valid', 'checked_in'].includes(row[5]!), row[5]);
  }
  const final = parseCsv((await exportCsv(f.t.owner.token, f.t.org.id, f.event.id)).text).slice(1);
  assert.ok(final.every((row) => row[5] === 'checked_in' && /Z$/.test(row[6]!)));
  clean(f.t.org.id);
});
