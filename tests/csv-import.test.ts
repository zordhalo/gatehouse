// Step 07 black-box rows T07-16..27: CSV import. Fresh tenant per test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, buyTicket, cancelEvent, createEvent, createTicketType, expectError, expectStatus, paidOrder, psql, publishedEvent, publishEvent,
  register, setupTenant, uniq,
} from './helpers.ts';
import { HEADER, attendees, counters, csvRows, importCsv, line, makeCsv, ok, outbox, remaining, subscribe, upload, evPath } from './checkin-helpers.ts';

async function base(tt: Record<string, unknown> = {}) {
  const t = await setupTenant();
  const { event, tt: ticketType } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 1000, quantity: 5000, ...tt });
  return { t, event, tt: ticketType };
}
type F = Awaited<ReturnType<typeof base>>;
const imp = (f: F, csv: string | Uint8Array, token = f.t.owner.token) => importCsv(token, f.t.org.id, f.event.id, csv);
const ticketCount = (eventId: string) => Number(psql(`select count(*) from tickets where event_id='${eventId}'`));
const all = async (f: F, query = 'limit=100') => (await attendees(f.t.owner.token, f.t.org.id, f.event.id, query)).body.items as any[];
const pathImport = (f: F) => `${evPath(f.t.org.id, f.event.id)}/attendees/import`;
const bigBytes = (n: number) => new Uint8Array(n).fill(0x61);

test('T07-16 import 3 valid rows: tickets at price 0, no order, no ledger, unique 128-bit codes, visible to the holder', async () => {
  const f = await base();
  const holder = await register({ name: 'Holder Person' });
  const u = uniq();
  const r = await imp(f, makeCsv([HEADER, [`a-${u}@test.example`, 'Ann', f.tt.name], [holder.email, 'Holder Csv', f.tt.name], [`c-${u}@test.example`, 'Cid', f.tt.name]]));
  expectStatus(r, 200);
  assert.deepEqual(r.body, { imported: 3, errors: [] });
  assert.equal(psql(`select count(*)||'|'||count(distinct code)||'|'||(min(length(code))>=32)::int||'|'||sum(price_cents)||'|'||count(order_id)||'|'||min(source) from tickets where event_id='${f.event.id}'`), '3|3|1|0|0|import');
  assert.equal(psql(`select count(*) from ledger where org_id='${f.t.org.id}'`), '0');
  assert.equal(psql(`select count(*) from orders where event_id='${f.event.id}'`), '0');
  const items = await all(f);
  assert.deepEqual(items.map((x) => x.holder_name), ['Ann', 'Holder Csv', 'Cid']);
  assert.ok(items.every((x) => x.order_id === null && x.status === 'valid' && x.ticket_type === f.tt.name));
  const mine = await api('GET', '/me/tickets', { token: holder.token });
  expectStatus(mine, 200);
  assert.ok(mine.body.items.some((x: any) => x.holder_email.toLowerCase() === holder.email.toLowerCase() && x.event_id === f.event.id), '/me/tickets shows the imported ticket');
});

test('T07-17 format variants all import correctly', async () => {
  const f = await base();
  const u = uniq();
  const e = (n: number) => `v${n}-${u}@test.example`;
  const g = f.tt.name;
  const variants: [string, string, string][] = [
    ['bom', `﻿email,name,ticket_type\n${e(1)},Bom Name,${g}\n`, 'Bom Name'],
    ['crlf', `email,name,ticket_type\r\n${e(2)},Crlf Name,${g}\r\n`, 'Crlf Name'],
    ['lf no final newline', `email,name,ticket_type\n${e(3)},Lf Name,${g}`, 'Lf Name'],
    // A newline inside a quoted name is parsed (src/lib/csv.test.ts) but rejected as a control character (T07-19, D73).
    ['quoted', `email,name,ticket_type\n${e(4)},"Doe, ""Jane"" Smith",${g}\n`, 'Doe, "Jane" Smith'],
    ['upper header', `EMAIL,NAME,TICKET_TYPE\n${e(5)},Upper Name,${g}\n`, 'Upper Name'],
    ['header whitespace', ` email , name , ticket_type \n${e(6)},Spaced Name,${g}\n`, 'Spaced Name'],
    ['reordered', `name,email,ticket_type\nReordered Name,${e(7)},${g}\n`, 'Reordered Name'],
    ['extra column', `email,name,ticket_type,notes,pad\n${e(8)},Extra Name,${g},ignored,"x,y"\n`, 'Extra Name'],
    ['quoted email and type', `email,name,ticket_type\n"${e(9)}","Quoted Name","${g}"\n`, 'Quoted Name'],
  ];
  for (const [label, csv, name] of variants) {
    const r = await imp(f, csv);
    expectStatus(r, 200);
    assert.deepEqual(r.body, { imported: 1, errors: [] }, label);
    const last = (await all(f, `q=${encodeURIComponent(u)}&limit=100`)).at(-1);
    assert.equal(last.holder_name, name, label);
    assert.equal(last.ticket_type, g, label);
  }
  assert.equal(ticketCount(f.event.id), variants.length);
  const withReorder = (await all(f, `q=${encodeURIComponent(e(7))}`))[0];
  assert.equal(withReorder.holder_email, e(7));
});

test('T07-18 invalid rows are reported with exact 1-based data row numbers and no raw values', async () => {
  const f = await base();
  const u = uniq();
  const csv = makeCsv([HEADER,
    [`r1-${u}@test.example`, 'One', f.tt.name],
    ['not-an-email-SECRETVALUE', 'Two', f.tt.name],
    [`r3-${u}@test.example`, 'Three', f.tt.name],
    [`r4-${u}@test.example`, 'Four', f.tt.name],
    [`r5-${u}@test.example`, 'Five', 'Nonexistent-TYPE-SECRET'],
    [`r6-${u}@test.example`, 'Six', f.tt.name]]);
  const r = await imp(f, csv);
  expectStatus(r, 200);
  assert.equal(r.body.imported, 4);
  assert.equal(r.body.errors.length, 2);
  assert.deepEqual(r.body.errors.map((x: any) => x.row), [2, 5]);
  for (const x of r.body.errors) {
    assert.deepEqual(Object.keys(x).sort(), ['reason', 'row']);
    assert.ok(typeof x.reason === 'string' && x.reason.length > 0);
  }
  assert.ok(!r.text.includes('SECRETVALUE') && !r.text.includes('SECRET'), 'reasons must not echo raw values');
  assert.deepEqual((await all(f)).map((x) => x.holder_name), ['One', 'Three', 'Four', 'Six']);
  assert.equal(counters(f.tt.id), '4,0');
});

test('T07-19 row matrix: each bad row is skipped and reported, blank lines are skipped and not counted', async () => {
  const f = await base();
  const u = uniq();
  const ok1 = (i: number, name = `Good ${i}`) => `g${i}-${u}@test.example,${name},${f.tt.name}`;
  const lines = [
    'email,name,ticket_type',
    ok1(1),                                        // 1 ok
    '',                                            // blank, not counted
    `bad-email,Bad Email,${f.tt.name}`,            // 2
    '',
    `e3-${u}@test.example,,${f.tt.name}`,          // 3 empty name
    `e4-${u}@test.example,${'n'.repeat(201)},${f.tt.name}`, // 4 name too long
    `e5-${u}@test.example,Bell\u0007Name,${f.tt.name}`,     // 5 control character
    `e6-${u}@test.example,Six,No Such Type`,       // 6 unknown type
    `e7-${u}@test.example,Seven`,                  // 7 too few columns
    `e8-${u}@test.example,Eight,${f.tt.name},extra`, // 8 too many columns
    ok1(9),                                        // 9 ok
    ok1(10, 'n'.repeat(200)),                      // 10 ok, name at the limit
    '',
  ];
  const r = await imp(f, lines.join('\n'));
  expectStatus(r, 200);
  assert.equal(r.body.imported, 3, r.text);
  assert.deepEqual(r.body.errors.map((x: any) => x.row), [2, 3, 4, 5, 6, 7, 8], r.text);
  assert.equal(ticketCount(f.event.id), 3);
  assert.equal(counters(f.tt.id), '3,0');
});

async function twoTypes(a: number, b: number) {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const A = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'Alpha', price_cents: 0, quantity: a });
  const B = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'Beta', price_cents: 0, quantity: b });
  await publishEvent(t.owner.token, t.org.id, event.id);
  return { t, event, A, B };
}

test('T07-20 valid rows exceeding remaining of ONE of two types: 409 sold_out, nothing created', async () => {
  const f = await twoTypes(5, 3);
  const rows = [...csvRows('Alpha', 3, 'al'), ...csvRows('Beta', 4, 'be')];
  expectError(await importCsv(f.t.owner.token, f.t.org.id, f.event.id, makeCsv([HEADER, ...rows])), 409, 'sold_out');
  assert.equal(ticketCount(f.event.id), 0);
  assert.deepEqual([counters(f.A.id), counters(f.B.id)], ['0,0', '0,0']);
  // same with invalid rows mixed in: still all-or-nothing
  const mixed = [...rows, ['bad-email', 'X', 'Alpha'], ['z@test.example', 'Y', 'Nope']];
  expectError(await importCsv(f.t.owner.token, f.t.org.id, f.event.id, makeCsv([HEADER, ...mixed])), 409, 'sold_out');
  assert.equal(ticketCount(f.event.id), 0);
  assert.deepEqual([counters(f.A.id), counters(f.B.id)], ['0,0', '0,0']);
  // the same import without the overflow works
  const fits = [...csvRows('Alpha', 5, 'ok'), ...csvRows('Beta', 3, 'ob')];
  expectStatus(await importCsv(f.t.owner.token, f.t.org.id, f.event.id, makeCsv([HEADER, ...fits])), 200);
  assert.deepEqual([counters(f.A.id), counters(f.B.id)], ['5,0', '3,0']);
});

test('T07-21 exactly remaining rows, then a public buy; and buy first then import', async () => {
  const f = await base({ quantity: 5 });
  const r = await imp(f, makeCsv([HEADER, ...csvRows(f.tt.name, 5)]));
  expectStatus(r, 200);
  assert.equal(r.body.imported, 5);
  assert.equal(await remaining(f.event.id, f.tt.id), 0);
  const buyer = await register();
  expectError(await buyTicket(buyer.token, f.event.id, line(f.tt.id, 1)), 409, 'sold_out');
  expectError(await imp(f, makeCsv([HEADER, ...csvRows(f.tt.name, 1, 'more')])), 409, 'sold_out');
  const g = await base({ quantity: 5 });
  expectStatus(await buyTicket(buyer.token, g.event.id, line(g.tt.id, 1)), 201);
  assert.equal(await remaining(g.event.id, g.tt.id), 4);
  expectError(await imp(g, makeCsv([HEADER, ...csvRows(g.tt.name, 5)])), 409, 'sold_out');
  expectStatus(await imp(g, makeCsv([HEADER, ...csvRows(g.tt.name, 4)])), 200);
  assert.equal(await remaining(g.event.id, g.tt.id), 0);
});

test('T07-22 limits: 1000 rows ok, 1001 rows 413, exactly 1 MiB ok, 1 MiB + 1 413, a 2 MB cell 413', async () => {
  const f = await base({ quantity: 20000 });
  const r = await imp(f, makeCsv([HEADER, ...csvRows(f.tt.name, 1000, 'lim')]));
  expectStatus(r, 200);
  assert.equal(r.body.imported, 1000);
  expectError(await imp(f, makeCsv([HEADER, ...csvRows(f.tt.name, 1001, 'over')])), 413, 'payload_too_large');
  assert.equal(ticketCount(f.event.id), 1000, '1001-row import created nothing');
  const sized = (total: number) => {
    const head = `email,name,ticket_type,pad\nsz-${uniq()}@test.example,Sized,${f.tt.name},`;
    const tail = '\n';
    return head + 'x'.repeat(total - head.length - tail.length) + tail;
  };
  const exact = sized(1_048_576);
  assert.equal(Buffer.byteLength(exact), 1_048_576);
  const okr = await imp(f, exact);
  expectStatus(okr, 200);
  assert.equal(okr.body.imported, 1);
  const plus = sized(1_048_577);
  assert.equal(Buffer.byteLength(plus), 1_048_577);
  expectError(await imp(f, plus), 413, 'payload_too_large');
  expectError(await imp(f, `email,name,ticket_type,pad\nbig@test.example,Big,${f.tt.name},${'y'.repeat(2 * 1024 * 1024)}\n`), 413, 'payload_too_large');
  assert.equal(ticketCount(f.event.id), 1001);
});

test('T07-23 bad requests: 400 validation_error; header-only file is 200 with imported 0', async () => {
  const f = await base();
  const fd = (build: (x: FormData) => void) => { const x = new FormData(); build(x); return x; };
  const good = `bad-${uniq()}@test.example,Name,${f.tt.name}`;
  const cases: [string, () => Promise<any>][] = [
    ['no file part', () => api('POST', pathImport(f), { token: f.t.owner.token, raw: fd((x) => x.append('note', 'hi')) })],
    ['wrong field name', () => upload('POST', pathImport(f), f.t.owner.token, { field: 'upload', filename: 'a.csv', bytes: `email,name,ticket_type\n${good}\n` })],
    ['json body', () => api('POST', pathImport(f), { token: f.t.owner.token, body: { file: 'x' } })],
    ['text/plain body', () => api('POST', pathImport(f), { token: f.t.owner.token, raw: `email,name,ticket_type\n${good}\n`, contentType: 'text/plain' })],
    ['empty file', () => imp(f, '')],
    ['no header row', () => imp(f, `${good}\n`)],
    ['missing column', () => imp(f, `email,name\n${good}\n`)],
    ['duplicate header', () => imp(f, `email,name,ticket_type,email\n${good},x\n`)],
    ['invalid utf-8', () => imp(f, new Uint8Array([0xff, 0xfe, 0x41, 0x2c, 0x42]))],
    ['invalid utf-8 in data', () => imp(f, Uint8Array.from([...Buffer.from('email,name,ticket_type\nu@test.example,'), 0xc3, 0x28, ...Buffer.from(`,${f.tt.name}\n`)]))],
  ];
  for (const [label, run] of cases) {
    const r = await run();
    assert.equal(r.status, 400, `${label}: ${r.status} ${r.text.slice(0, 200)}`);
    assert.equal(r.body?.error?.code, 'validation_error', label);
  }
  assert.equal(ticketCount(f.event.id), 0);
  const h = await imp(f, 'email,name,ticket_type\n');
  expectStatus(h, 200);
  assert.deepEqual(h.body, { imported: 0, errors: [] });
});

test('T07-24 event state: cancelled 409 event_cancelled, draft and started 200', async () => {
  const t = await setupTenant();
  const draft = await createEvent(t.owner.token, t.org.id);
  const dtt = await createTicketType(t.owner.token, t.org.id, draft.id, { quantity: 10 });
  expectStatus(await importCsv(t.owner.token, t.org.id, draft.id, makeCsv([HEADER, ...csvRows(dtt.name, 1, 'dr')])), 200);
  const started = await publishedEvent(t.owner.token, t.org.id, { quantity: 10 });
  psql(`update events set starts_at = now() - interval '2 hours', ends_at = now() - interval '1 hour' where id='${started.event.id}'`);
  expectStatus(await importCsv(t.owner.token, t.org.id, started.event.id, makeCsv([HEADER, ...csvRows(started.tt.name, 1, 'st')])), 200);
  const c = await publishedEvent(t.owner.token, t.org.id, { quantity: 10 });
  expectStatus(await cancelEvent(t.owner.token, t.org.id, c.event.id), 200);
  expectError(await importCsv(t.owner.token, t.org.id, c.event.id, makeCsv([HEADER, ...csvRows(c.tt.name, 1, 'ca')])), 409, 'event_cancelled');
  assert.equal(ticketCount(c.event.id), 0);
});

test('T07-25 access and precedence: 404 beats 413, 401 beats 413', async () => {
  const f = await base();
  const csv = makeCsv([HEADER, ...csvRows(f.tt.name, 1, 'ac')]);
  const buyer = await register();
  await paidOrder(buyer.token, f.event.id, line(f.tt.id, 1));
  expectStatus(await imp(f, csv, f.t.staff.token), 200);
  expectStatus(await imp(f, csv, f.t.owner.token), 200);
  expectError(await imp(f, csv, buyer.token), 404, 'not_found');
  expectError(await imp(f, csv, f.t.outsider.token), 404, 'not_found');
  expectError(await importCsv(undefined, f.t.org.id, f.event.id, csv), 401, 'unauthenticated');
  const t2 = await setupTenant();
  expectError(await importCsv(t2.owner.token, t2.org.id, f.event.id, csv), 404, 'not_found');
  const two = bigBytes(2 * 1024 * 1024);
  expectError(await imp(f, two, f.t.outsider.token), 404, 'not_found');
  expectError(await importCsv(undefined, f.t.org.id, f.event.id, two), 401, 'unauthenticated');
  expectError(await imp(f, two, f.t.staff.token), 413, 'payload_too_large');
});

test('T07-26 extra form fields ignored, duplicate emails each get a ticket, duplicate type names resolve to the oldest', async () => {
  const f = await base();
  const u = uniq();
  const csv = makeCsv([HEADER, [`dup-${u}@test.example`, 'Dup One', f.tt.name], [`dup-${u}@test.example`, 'Dup Two', f.tt.name]]);
  const r = await imp(f, csv, f.t.owner.token);
  expectStatus(r, 200);
  const g = await base();
  const withExtras = await importCsv(g.t.owner.token, g.t.org.id, g.event.id, csv, { extra: [['ticket_type_id', 'tt_other'], ['price', '99999']] });
  expectStatus(withExtras, 200);
  assert.equal(withExtras.body.imported, 2);
  const items = await all(g);
  assert.equal(items.length, 2);
  assert.ok(items.every((x) => x.ticket_type_id === g.tt.id));
  assert.equal(psql(`select sum(price_cents) from tickets where event_id='${g.event.id}'`), '0');
  // duplicate type names: oldest wins
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const first = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'Same', quantity: 10 });
  const second = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'Same', quantity: 10 });
  const d = await importCsv(t.owner.token, t.org.id, event.id, makeCsv([HEADER, ...csvRows('Same', 2, 'sn')]));
  expectStatus(d, 200);
  assert.deepEqual([counters(first.id), counters(second.id)], ['2,0', '0,0']);
});

test('T07-27 import side effects: no webhook events, no ledger rows, no orders', async () => {
  const f = await base();
  subscribe(f.t.org.id, "'order.paid','order.refunded','event.cancelled','ticket.checked_in'");
  const before = Number(psql(`select count(*) from webhook_events where org_id='${f.t.org.id}'`));
  expectStatus(await imp(f, makeCsv([HEADER, ...csvRows(f.tt.name, 5, 'fx')])), 200);
  assert.equal(Number(psql(`select count(*) from webhook_events where org_id='${f.t.org.id}'`)), before);
  assert.equal(outbox(f.t.org.id, 'ticket.checked_in'), 0);
  assert.equal(psql(`select count(*) from ledger where org_id='${f.t.org.id}'`), '0');
  assert.equal(psql(`select count(*) from orders where org_id='${f.t.org.id}'`), '0');
  assert.equal(psql(`select count(*) from refunds where org_id='${f.t.org.id}'`), '0');
});
