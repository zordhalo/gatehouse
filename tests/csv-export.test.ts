// Step 07 black-box rows T07-28..32: attendee CSV export. Fresh tenant per test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, cancelEvent, createTicketType, expectError, expectStatus, paidOrder, publishedEvent, refund, register,
  setupTenant, uniq, PASSWORD, newEmail,
} from './helpers.ts';
import { EXPORT_HEADER, HEADER, attendees, checkIn, csvRows, exportCsv, importCsv, line, makeCsv, ok, parseCsv } from './checkin-helpers.ts';

async function base(tt: Record<string, unknown> = {}) {
  const t = await setupTenant();
  const { event, tt: ticketType } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 500, quantity: 5000, max_per_order: 50, ...tt });
  return { t, event, tt: ticketType };
}
type F = Awaited<ReturnType<typeof base>>;
const items = async (f: F) => (await attendees(f.t.owner.token, f.t.org.id, f.event.id, 'limit=100')).body.items as any[];
const exp = async (f: F) => {
  const r = await exportCsv(f.t.owner.token, f.t.org.id, f.event.id);
  expectStatus(r, 200);
  return r;
};
/** The spec's neutralisation rule, written independently of the server. */
const neutral = (v: string) => (/^(?:[=+\-@\t\r]|\s+[=+\-@])/.test(v) ? `'${v}` : v);
const DANGEROUS = /^[=+\-@\t\r]/;

test('T07-28 export basics: header, every ticket in every status, headers, checked_in_at format', async () => {
  const f = await base();
  const buyer = await register({ name: 'Buyer Person' });
  const paid = await paidOrder(buyer.token, f.event.id, line(f.tt.id, 3));
  expectStatus(await refund(f.t.owner.token, f.t.org.id, paid.order.id, [paid.tickets[2].id]), 201);
  expectStatus(await checkIn(f.t.staff.token, f.t.org.id, f.event.id, paid.tickets[0].code), 200);
  ok(await importCsv(f.t.owner.token, f.t.org.id, f.event.id, makeCsv([HEADER, ...csvRows(f.tt.name, 2, 'ex')])));
  const r = await exportCsv(f.t.owner.token, f.t.org.id, f.event.id);
  expectStatus(r, 200);
  assert.match(r.headers.get('content-type') ?? '', /^text\/csv(;\s*charset=utf-8)?$/i);
  assert.match(r.headers.get('content-disposition') ?? '', /^attachment/i);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(r.text.startsWith(`${EXPORT_HEADER}\n`), `header line: ${r.text.slice(0, 120)}`);
  assert.ok(!r.text.startsWith('﻿'), 'no BOM');
  assert.ok(!r.text.includes('\r'), 'LF line endings only');
  assert.ok(r.text.endsWith('\n'));
  const rows = parseCsv(r.text);
  assert.deepEqual(rows[0], EXPORT_HEADER.split(','));
  const list = await items(f);
  assert.equal(rows.length - 1, list.length);
  assert.equal(list.length, 5);
  rows.slice(1).forEach((row, i) => {
    const a = list[i];
    assert.equal(row.length, 7); // + seat column (Addendum B)
    assert.deepEqual(row.slice(0, 6), [a.id, a.holder_email, a.holder_name, a.ticket_type, a.seat ?? '', a.status].map(neutral));
    assert.equal(row[6], a.checked_in_at ?? '', 'checked_in_at empty or the API timestamp');
    if (row[6]) assert.match(row[6], /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  });
  assert.deepEqual(rows.slice(1).map((x) => x[5]), ['checked_in', 'valid', 'void', 'valid', 'valid']);
});

test('T07-29 formula injection: no cell of any row begins with = + - @ TAB CR; user cells get a single quote prefix', async () => {
  const f = await base();
  const t = f.t;
  // hostile ticket-type names (ticket_type is a user-data cell too)
  const hostileTypes = ['=SUM(1)', '+typ', '-typ', '@typ'];
  const types = [f.tt.name];
  for (const name of hostileTypes) types.push((await createTicketType(t.owner.token, t.org.id, f.event.id, { name, quantity: 50, price_cents: 0 })).name);
  const hostileNames = ["=cmd|' /C calc'!A0", '+1+1', '-2+3', '@SUM(A1)', ' =1+1', '  @x', '\tcmd', '\rcmd', "=HYPERLINK(\"http://evil.example\",\"x\")"];
  const u = uniq();
  const rows = hostileNames.map((n, i) => [`h${i}-${u}@test.example`, n, types[i % types.length]!]);
  // hostile-looking but valid emails; the server may refuse some, which is fine
  const emails = ['+user@x.example', '-dash@x.example', '=eq@x.example'];
  emails.forEach((e, i) => rows.push([e, `Plain ${i}`, f.tt.name]));
  const imp = await importCsv(t.owner.token, t.org.id, f.event.id, makeCsv([HEADER, ...rows]));
  expectStatus(imp, 200);
  // buyers whose registered names are hostile: holder_name is the buyer's name
  for (const n of ['\tbuyer', '=BUY()']) {
    const email = newEmail('hb');
    const reg = await api('POST', '/auth/register', { body: { email, password: PASSWORD, name: n } });
    if (reg.status === 201) await paidOrder(reg.body.token, f.event.id, line(f.tt.id, 1));
  }
  const list = await items(f);
  assert.ok(list.length >= 5, `only ${list.length} tickets exist; hostile imports were mostly refused: ${imp.text.slice(0, 300)}`);
  const r = await exp(f);
  const parsed = parseCsv(r.text);
  assert.equal(parsed.length - 1, list.length);
  for (const row of parsed.slice(1)) {
    for (const cell of row) assert.ok(!DANGEROUS.test(cell), `cell starts with a formula character: ${JSON.stringify(cell)}`);
  }
  parsed.slice(1).forEach((row, i) => {
    const a = list[i];
    assert.equal(row[1], neutral(a.holder_email));
    assert.equal(row[2], neutral(a.holder_name));
    assert.equal(row[3], neutral(a.ticket_type));
    if (/^(?:[=+\-@\t\r]|\s+[=+\-@])/.test(a.holder_name)) assert.ok(row[2]!.startsWith("'") && !row[2]!.startsWith("''"), `name not prefixed once: ${JSON.stringify(row[2])}`);
  });
  assert.ok(parsed.slice(1).some((row) => row[2]!.startsWith("'")), 'at least one hostile name was stored and neutralised');
});

test('T07-30 escaping round trip through an independent RFC 4180 parser', async () => {
  const f = await base();
  const u = uniq();
  const names = ['Smith, John', 'Say "hi" now', 'line1\nline2', ' leading space', 'trailing space ', 'Émile 😀 Zoë', 'שלום עולם', '田中太郎', 'n'.repeat(200), 'comma, "quote", and\nnewline'];
  const rows = names.map((n, i) => [`rt${i}-${u}@test.example`, n, f.tt.name]);
  const imp = await importCsv(f.t.owner.token, f.t.org.id, f.event.id, makeCsv([HEADER, ...rows]));
  expectStatus(imp, 200);
  assert.ok(imp.body.errors.length <= 2, `at most the newline rows may be refused: ${imp.text}`);
  const list = await items(f);
  assert.ok(list.length >= names.length - 2);
  const r = await exp(f);
  assert.ok(!r.text.startsWith('﻿'), 'no BOM');
  assert.ok(!r.text.includes('\r'), 'LF only');
  const parsed = parseCsv(r.text);
  assert.equal(parsed.length - 1, list.length);
  parsed.slice(1).forEach((row, i) => {
    const a = list[i];
    assert.equal(row.length, 7, `row ${i} column count`);
    assert.equal(row[0], a.id);
    assert.equal(row[1], a.holder_email);
    assert.equal(row[2], a.holder_name, `name round trip: ${JSON.stringify(a.holder_name)}`);
    assert.equal(row[3], a.ticket_type);
  });
  // the name content survived exactly (none of these start with a formula character)
  const got = new Set(parsed.slice(1).map((x) => x[2]));
  // Import trims surrounding whitespace from every cell (D73), so padded names arrive trimmed.
  for (const n of ['Smith, John', 'Say "hi" now', 'leading space', 'trailing space', 'Émile 😀 Zoë', 'שלום עולם', '田中太郎', 'n'.repeat(200)]) assert.ok(got.has(n), `missing ${JSON.stringify(n)}`);
});

test('T07-31 export of 10,000 tickets: 10,000 data rows within 2 s', async () => {
  const f = await base({ quantity: 10_000 });
  for (let i = 0; i < 10; i++) {
    const r = await importCsv(f.t.owner.token, f.t.org.id, f.event.id, makeCsv([HEADER, ...csvRows(f.tt.name, 1000, `bulk${i}`)]));
    expectStatus(r, 200);
    assert.equal(r.body.imported, 1000);
  }
  const t0 = performance.now();
  const r = await exportCsv(f.t.owner.token, f.t.org.id, f.event.id);
  const ms = performance.now() - t0;
  expectStatus(r, 200);
  const rows = parseCsv(r.text);
  assert.equal(rows.length - 1, 10_000);
  assert.equal(new Set(rows.slice(1).map((x) => x[0])).size, 10_000, 'distinct ticket ids');
  assert.ok(ms < 2000, `export of 10,000 tickets took ${Math.round(ms)} ms`);
});

test('T07-32 export access matrix; a cancelled event still exports its void tickets', async () => {
  const f = await base();
  const buyer = await register();
  const paid = await paidOrder(buyer.token, f.event.id, line(f.tt.id, 2));
  expectStatus(await exportCsv(f.t.owner.token, f.t.org.id, f.event.id), 200);
  expectStatus(await exportCsv(f.t.staff.token, f.t.org.id, f.event.id), 200);
  expectError(await exportCsv(buyer.token, f.t.org.id, f.event.id), 404, 'not_found');
  expectError(await exportCsv(f.t.outsider.token, f.t.org.id, f.event.id), 404, 'not_found');
  expectError(await exportCsv(undefined, f.t.org.id, f.event.id), 401, 'unauthenticated');
  const t2 = await setupTenant();
  expectError(await exportCsv(t2.owner.token, t2.org.id, f.event.id), 404, 'not_found');
  expectError(await exportCsv(f.t.owner.token, f.t.org.id, 'evt_nope'), 404, 'not_found');
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  const r = await exportCsv(f.t.owner.token, f.t.org.id, f.event.id);
  expectStatus(r, 200);
  const rows = parseCsv(r.text).slice(1);
  assert.deepEqual(rows.map((x) => x[0]).sort(), paid.tickets.map((x: any) => x.id).sort());
  assert.ok(rows.every((x) => x[5] === 'void'));
});
