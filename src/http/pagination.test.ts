import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeCursor, encodeCursor, parsePage, toPage } from './pagination.ts';
import { AppError } from '../errors.ts';

const P = { key: Buffer.alloc(32, 1), tag: 'orgs', scope: 'usr_a' };
const bad = (q: any) => assert.throws(() => parsePage(q, P), (e: any) => e instanceof AppError && e.status === 400);

test('T01-49 limit table', () => {
  const lim = (v?: any) => parsePage(v === undefined ? {} : { limit: v }, P).limit;
  assert.equal(lim(), 50); assert.equal(lim('1'), 1); assert.equal(lim('100'), 100); assert.equal(lim('101'), 100);
  assert.equal(lim('99999999999999999999'), 100); assert.equal(lim('007'), 7);
  for (const v of ['0', '-1', '-0', 'abc', '1.5', '1e2', '+5', ' 5', '', '0x10', '٥', ['1', '2']]) bad({ limit: v });
});

test('T01-50/53 cursor round trip and tamper cases', () => {
  const c = encodeCursor(P.key, P.tag, P.scope, 42);
  assert.equal(parsePage({ cursor: c }, P).after, 42);
  const flip = c.slice(0, 3) + (c[3] === 'A' ? 'B' : 'A') + c.slice(4);
  for (const x of [flip, c.slice(0, -2), c.replace('.', ''), '', 'x'.repeat(10_000), 'é.é', c + 'A', c + '.x']) bad({ cursor: x });
  assert.equal(decodeCursor(P.key, c, 'events', P.scope), null);
  assert.equal(decodeCursor(P.key, c, P.tag, 'usr_b'), null);
  assert.equal(decodeCursor(Buffer.alloc(32, 2), c, P.tag, P.scope), null);
  for (const k of [-1, 0, 1.5, 2 ** 53]) assert.equal(decodeCursor(P.key, encodeCursor(P.key, P.tag, P.scope, k), P.tag, P.scope), null);
});

test('T01-51/52 toPage and a keyset walk see every row once', () => {
  const rows = Array.from({ length: 250 }, (_, i) => ({ seq: i + 1, id: `r${i + 1}` }));
  const map = (r: any) => ({ id: r.id });
  assert.deepEqual(toPage([], 5, P, map), { items: [], next_cursor: null });
  assert.equal(toPage(rows.slice(0, 5), 5, P, map).next_cursor, null);
  assert.ok(!('seq' in (toPage(rows.slice(0, 6), 5, P, map).items[0] as any)));
  for (const limit of [1, 7, 50, 100]) {
    const all = rows.slice();
    const seen: string[] = [];
    let cursor: string | undefined;
    let added = false;
    for (;;) {
      const pg = parsePage(cursor ? { limit: String(limit), cursor } : { limit: String(limit) }, P);
      const got = all.filter((r) => r.seq > pg.after).slice(0, pg.limit + 1);
      const page = toPage(got, pg.limit, P, map);
      seen.push(...page.items.map((i: any) => i.id));
      if (!added && seen.length >= 100) { for (let i = 0; i < 20; i++) all.push({ seq: all.length + 1, id: `r${all.length + 1}` }); added = true; }
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    assert.equal(seen.length, 270);
    assert.equal(new Set(seen).size, 270);
  }
});
