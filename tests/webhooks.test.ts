// Step 08 rows T08-01..10, 11 (HTTP part), 12..14, 15..17, 20 (HTTP part), 22..24, 59: webhook CRUD, validation, access matrix and the
// SSRF guard at register time. Runs on either stack: nothing here needs a delivery. Fresh tenant per test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, createOrg, expectError, expectStatus, register, setupTenant } from './helpers.ts';
import { createWebhook, deleteWebhook, deliveriesRes, hooksPath, listWebhooks, SKIP } from './webhook-receiver.ts';

const OK_URL = 'https://8.8.8.8/hook'; // public IP literal: passes the guard without DNS
const ALL = ['order.paid', 'order.refunded', 'ticket.checked_in', 'waitlist.promoted', 'event.cancelled'];
const good = (extra: Record<string, unknown> = {}) => ({ url: OK_URL, events: ['order.paid'], ...extra });
const validation = (r: Parameters<typeof expectError>[0]) => expectError(r, 400, 'validation_error');

async function withHook() {
  const t = await setupTenant();
  const r = await createWebhook(t.owner.token, t.org.id, good());
  expectStatus(r, 201);
  return { t, hook: r.body.webhook, secret: r.body.secret as string };
}

test('T08-01 owner registers a webhook: 201 {webhook, secret}', async () => {
  const t = await setupTenant();
  const r = await createWebhook(t.owner.token, t.org.id, { url: OK_URL, events: ['order.paid', 'order.refunded'] });
  expectStatus(r, 201);
  assert.deepEqual(Object.keys(r.body).sort(), ['secret', 'webhook']);
  assert.match(r.body.secret, /^whsec_[A-Za-z0-9_-]{20,}$/);
  for (const k of ['id', 'org_id', 'url', 'events', 'created_at']) assert.ok(k in r.body.webhook, `webhook.${k} missing`);
  assert.equal(r.body.webhook.org_id, t.org.id);
  assert.equal(r.body.webhook.url, OK_URL);
  assert.deepEqual([...r.body.webhook.events].sort(), ['order.paid', 'order.refunded']);
  assert.match(r.body.webhook.created_at, /Z$/);
  assert.ok(!('secret' in r.body.webhook), 'secret must not sit inside the webhook object');
  const b = await createWebhook(t.owner.token, t.org.id, { url: OK_URL, events: ['order.paid'] });
  assert.notEqual(b.body.secret, r.body.secret, 'each webhook gets its own secret');
});

test('T08-02 the secret is shown once: list, delete, deliveries and error bodies never contain it', async () => {
  const { t, hook, secret } = await withHook();
  const list = await listWebhooks(t.owner.token, t.org.id);
  expectStatus(list, 200);
  const dl = await deliveriesRes(t.owner.token, t.org.id, hook.id);
  expectStatus(dl, 200);
  for (const r of [list, dl]) {
    assert.ok(!r.text.includes(secret) && !r.text.includes('whsec_'), `secret leaked: ${r.text.slice(0, 200)}`);
  }
  assert.ok(list.body.items.every((w: any) => !('secret' in w)), 'list items must have no secret key');
  const bad = await createWebhook(t.owner.token, t.org.id, { url: 'http://127.0.0.1/', events: ['order.paid'] });
  assert.ok(!bad.text.includes('whsec_'));
  const del = await deleteWebhook(t.owner.token, t.org.id, hook.id);
  expectStatus(del, 204);
  assert.equal(del.text, '');
});

test('T08-03 client-supplied secret, id, org_id are ignored', async () => {
  const t = await setupTenant();
  const other = await createOrg(t.owner.token);
  const r = await createWebhook(t.owner.token, t.org.id, good({ secret: 'whsec_mine', id: '00000000-0000-4000-8000-000000000000', org_id: other.org.id, created_at: '2000-01-01T00:00:00Z' }));
  expectStatus(r, 201);
  assert.notEqual(r.body.secret, 'whsec_mine');
  assert.notEqual(r.body.webhook.id, '00000000-0000-4000-8000-000000000000');
  assert.equal(r.body.webhook.org_id, t.org.id);
  assert.notEqual(r.body.webhook.created_at, '2000-01-01T00:00:00Z');
  assert.equal((await listWebhooks(t.owner.token, other.org.id)).body.items.length, 0);
});

test('T08-04 staff get 403 forbidden on all four routes', async () => {
  const { t, hook } = await withHook();
  expectError(await createWebhook(t.staff.token, t.org.id, good()), 403, 'forbidden');
  expectError(await listWebhooks(t.staff.token, t.org.id), 403, 'forbidden');
  expectError(await deleteWebhook(t.staff.token, t.org.id, hook.id), 403, 'forbidden');
  expectError(await deliveriesRes(t.staff.token, t.org.id, hook.id), 403, 'forbidden');
  expectStatus(await listWebhooks(t.owner.token, t.org.id), 200); // the staff DELETE changed nothing
  assert.equal((await listWebhooks(t.owner.token, t.org.id)).body.items.length, 1);
});

test('T08-05 non-members and plain attendees get 404 not_found on all four routes', async () => {
  const { t, hook } = await withHook();
  const attendee = await register({ name: 'Attendee' });
  for (const who of [t.outsider, attendee]) {
    expectError(await createWebhook(who.token, t.org.id, good()), 404, 'not_found');
    expectError(await listWebhooks(who.token, t.org.id), 404, 'not_found');
    expectError(await deleteWebhook(who.token, t.org.id, hook.id), 404, 'not_found');
    expectError(await deliveriesRes(who.token, t.org.id, hook.id), 404, 'not_found');
  }
  assert.equal((await listWebhooks(t.owner.token, t.org.id)).body.items.length, 1);
});

test('T08-06 missing, garbage and wrong-scheme credentials: 401 unauthenticated on all four routes, even with a bad body', async () => {
  const { t, hook } = await withHook();
  const calls: [string, string, unknown][] = [
    ['POST', hooksPath(t.org.id), { url: 'nope', events: [] }],
    ['GET', hooksPath(t.org.id), undefined],
    ['DELETE', hooksPath(t.org.id, hook.id), undefined],
    ['GET', `${hooksPath(t.org.id, hook.id)}/deliveries`, undefined],
  ];
  for (const [m, p, body] of calls) {
    expectError(await api(m, p, { body }), 401, 'unauthenticated');
    expectError(await api(m, p, { token: 'garbage.token.value', body }), 401, 'unauthenticated');
    expectError(await api(m, p, { headers: { authorization: 'Basic Zm9vOmJhcg==' }, body }), 401, 'unauthenticated');
  }
  assert.equal((await listWebhooks(t.owner.token, t.org.id)).body.items.length, 1);
});

test('T08-07 precedence 401 > 404 > 403 > 400: non-member 404, staff 403, owner 400 (bad body and blocked url)', async () => {
  const t = await setupTenant();
  const bad = { url: 'not a url', events: [] };
  expectError(await createWebhook(t.outsider.token, t.org.id, bad), 404, 'not_found');
  expectError(await createWebhook(t.staff.token, t.org.id, bad), 403, 'forbidden');
  validation(await createWebhook(t.owner.token, t.org.id, bad));
  validation(await createWebhook(t.owner.token, t.org.id, { url: 'http://127.0.0.1/', events: ['order.paid'] }));
});

test('T08-08 events validation: missing, [], non-array, unknown type, non-string item, null item all 400', async () => {
  const t = await setupTenant();
  const cases: [string, unknown][] = [
    ['missing', { url: OK_URL }],
    ['empty array', { url: OK_URL, events: [] }],
    ['string', { url: OK_URL, events: 'order.paid' }],
    ['object', { url: OK_URL, events: { 0: 'order.paid' } }],
    ['null', { url: OK_URL, events: null }],
    ['unknown type', { url: OK_URL, events: ['order.paid', 'order.exploded'] }],
    ['wrong case', { url: OK_URL, events: ['ORDER.PAID'] }],
    ['number item', { url: OK_URL, events: [1] }],
    ['null item', { url: OK_URL, events: ['order.paid', null] }],
    ['nested array', { url: OK_URL, events: [['order.paid']] }],
  ];
  for (const [name, body] of cases) {
    const r = await createWebhook(t.owner.token, t.org.id, body);
    assert.equal(r.status, 400, `${name}: expected 400, got ${r.status} ${r.text.slice(0, 200)}`);
    validation(r);
  }
  assert.equal((await listWebhooks(t.owner.token, t.org.id)).body.items.length, 0, 'no rejected body may leave a row behind');
});

test('T08-09 all five event types register; duplicates in the array are stored once', async () => {
  const t = await setupTenant();
  const all = await createWebhook(t.owner.token, t.org.id, { url: OK_URL, events: ALL });
  expectStatus(all, 201);
  assert.deepEqual([...all.body.webhook.events].sort(), [...ALL].sort());
  const dup = await createWebhook(t.owner.token, t.org.id, { url: OK_URL, events: ['order.paid', 'order.paid', 'order.refunded', 'order.paid'] });
  expectStatus(dup, 201);
  assert.deepEqual([...dup.body.webhook.events].sort(), ['order.paid', 'order.refunded']);
  const listed = (await listWebhooks(t.owner.token, t.org.id)).body.items.find((w: any) => w.id === dup.body.webhook.id);
  assert.deepEqual([...listed.events].sort(), ['order.paid', 'order.refunded']);
});

test('T08-10 url validation: missing, number, empty, 2049 chars, not a url, over-long boundary 2048', async () => {
  const t = await setupTenant();
  const long = (n: number) => 'https://8.8.8.8/' + 'a'.repeat(n - 'https://8.8.8.8/'.length);
  for (const [name, url] of [['missing', undefined], ['number', 42], ['empty', ''], ['null', null], ['object', {}], ['not a url', 'not a url'], ['no scheme', '8.8.8.8/hook'], ['2049 chars', long(2049)]] as [string, unknown][]) {
    const r = await createWebhook(t.owner.token, t.org.id, { url, events: ['order.paid'] });
    assert.equal(r.status, 400, `${name}: expected 400, got ${r.status} ${r.text.slice(0, 200)}`);
    validation(r);
  }
  expectStatus(await createWebhook(t.owner.token, t.org.id, { url: long(2048), events: ['order.paid'] }), 201);
});

test('T08-11 schemes and credentials: only http/https without userinfo pass', async () => {
  const t = await setupTenant();
  for (const url of ['ftp://8.8.8.8/x', 'file:///etc/passwd', 'gopher://8.8.8.8/', 'javascript:alert(1)', 'data:text/plain,hi', 'ws://8.8.8.8/', 'http://user:pw@8.8.8.8/', 'http://user@8.8.8.8/', 'http://127.0.0.1@evil.example/', 'https://:pw@8.8.8.8/']) {
    const r = await createWebhook(t.owner.token, t.org.id, { url, events: ['order.paid'] });
    assert.equal(r.status, 400, `${url}: expected 400, got ${r.status} ${r.text.slice(0, 200)}`);
    validation(r);
  }
  for (const url of ['http://8.8.8.8/hook', 'https://8.8.8.8/hook?x=1', 'HTTP://8.8.8.8:8080/a/b']) {
    expectStatus(await createWebhook(t.owner.token, t.org.id, { url, events: ['order.paid'] }), 201);
  }
});

async function expectBlocked(urls: string[]) {
  const t = await setupTenant();
  for (const url of urls) {
    const r = await createWebhook(t.owner.token, t.org.id, { url, events: ['order.paid'] });
    assert.equal(r.status, 400, `${url}: expected 400, got ${r.status} ${r.text.slice(0, 200)}`);
    validation(r);
  }
  assert.equal((await listWebhooks(t.owner.token, t.org.id)).body.items.length, 0);
}
async function expectAllowed(urls: string[]) {
  const t = await setupTenant();
  for (const url of urls) {
    const r = await createWebhook(t.owner.token, t.org.id, { url, events: ['order.paid'] });
    assert.equal(r.status, 201, `${url}: expected 201, got ${r.status} ${r.text.slice(0, 200)}`);
  }
}

test('T08-12 IPv4 literals blocked at register (loopback, private, link-local, metadata, CGNAT, multicast, broadcast)', () =>
  expectBlocked(['127.0.0.1', '127.255.255.254', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '224.0.0.1', '255.255.255.255'].flatMap((h) => [`http://${h}/hook`, `https://${h}:8443/hook`])));

test('T08-13 alternate IPv4 spellings are blocked (decimal, hex, octal, short forms)', () =>
  expectBlocked(['2130706433', '0x7f000001', '0177.0.0.1', '127.1', '0', '017700000001', '0x7f.1', '3232235777'].map((h) => `http://${h}/hook`)));

test('T08-14 IPv6 loopback, ULA, link-local, mapped/translated private addresses are blocked', () =>
  expectBlocked(['[::1]', '[::]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[::ffff:10.0.0.1]', '[::ffff:169.254.169.254]', '[fd00::1]', '[fd00:ec2::254]', '[fc00::1]', '[fe80::1]', '[2002:7f00:1::]', '[64:ff9b::7f00:1]', '[::127.0.0.1]', '[fe80::1%25eth0]'].map((h) => `http://${h}/hook`)));

test('T08-15 public addresses are accepted (IPv4 and IPv6 literals)', () =>
  expectAllowed(['http://8.8.8.8/h', 'http://172.32.0.1/h', 'http://100.63.255.255/h', 'https://[2606:4700:4700::1111]/h']));

test('T08-16 range boundaries: just outside a blocked range passes, just inside is rejected', async () => {
  await expectAllowed(['172.15.255.255', '172.32.0.0', '100.128.0.0', '169.253.255.255', '11.0.0.1', '192.167.255.255', '192.169.0.0'].map((h) => `http://${h}/h`));
  await expectBlocked(['172.16.0.0', '172.31.255.255', '100.127.255.255', '169.254.0.0', '10.255.255.255', '192.168.0.0', '192.168.255.255', '127.0.0.0'].map((h) => `http://${h}/h`));
});

test('T08-17 localhost spellings are rejected, and the message does not echo a resolved address', async () => {
  const t = await setupTenant();
  for (const h of ['localhost', 'LOCALHOST', 'localhost.', 'a.localhost', 'foo.bar.localhost', 'LocalHost:8080']) {
    const r = await createWebhook(t.owner.token, t.org.id, { url: `http://${h}/hook`, events: ['order.paid'] });
    assert.equal(r.status, 400, `${h}: expected 400, got ${r.status} ${r.text.slice(0, 200)}`);
    validation(r);
    assert.ok(!/127\.0\.0\.1|::1/.test(r.body.error.message), `message leaks the resolved address: ${r.body.error.message}`);
  }
});

test('T08-20 allow-list: host.docker.internal registers in any case, with credentials it is still rejected', { skip: SKIP }, async () => {
  await expectAllowed(['http://host.docker.internal:9/hook', 'HTTP://HOST.Docker.Internal/hook', 'https://Host.Docker.Internal:8443/x']);
  await expectBlocked(['http://host.docker.internal@127.0.0.1/', 'http://127.0.0.1#@host.docker.internal/', 'http://127.0.0.1/host.docker.internal']);
});

test('T08-22 list: oldest first, pages with next_cursor, limit rules, forged and foreign cursors rejected', async () => {
  const t = await setupTenant();
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await createWebhook(t.owner.token, t.org.id, { url: `https://8.8.8.8/h${i}`, events: ['order.paid'] });
    expectStatus(r, 201);
    ids.push(r.body.webhook.id);
  }
  const full = await listWebhooks(t.owner.token, t.org.id);
  expectStatus(full, 200);
  assert.deepEqual(Object.keys(full.body).sort(), ['items', 'next_cursor']);
  assert.deepEqual(full.body.items.map((w: any) => w.id), ids, 'oldest first');
  assert.equal(full.body.next_cursor, null);
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const r = await listWebhooks(t.owner.token, t.org.id, `?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    expectStatus(r, 200);
    assert.ok(r.body.items.length <= 2);
    seen.push(...r.body.items.map((w: any) => w.id));
    cursor = r.body.next_cursor;
    pages++;
    assert.ok(pages <= 3, 'too many pages');
  } while (cursor);
  assert.deepEqual(seen, ids);
  assert.equal(pages, 3);
  expectStatus(await listWebhooks(t.owner.token, t.org.id, '?limit=101'), 200);
  expectStatus(await listWebhooks(t.owner.token, t.org.id, '?limit=100'), 200);
  for (const q of ['?limit=0', '?limit=-1', '?limit=abc', '?limit=1.5', '?cursor=forged', '?cursor=', '?limit=2&cursor=eyJpZCI6MX0']) {
    const r = await listWebhooks(t.owner.token, t.org.id, q);
    assert.equal(r.status, 400, `${q}: expected 400, got ${r.status} ${r.text.slice(0, 200)}`);
    validation(r);
  }
  // a genuine cursor from another route is not valid here
  const members = await api('GET', `/orgs/${t.org.id}/members?limit=1`, { token: t.owner.token });
  expectStatus(members, 200);
  assert.ok(members.body.next_cursor, 'fixture: members list (owner+staff) should paginate at limit=1');
  validation(await listWebhooks(t.owner.token, t.org.id, `?cursor=${encodeURIComponent(members.body.next_cursor)}`));
});

test('T08-23 org scoping: list is isolated, DELETE and deliveries with another org\'s webhook id are 404', async () => {
  const a = await withHook();
  const b = await withHook();
  const la = (await listWebhooks(a.t.owner.token, a.t.org.id)).body.items.map((w: any) => w.id);
  assert.deepEqual(la, [a.hook.id]);
  // owner of A is not a member of B: B's route is 404; A's route with B's id is 404 too
  expectError(await deleteWebhook(a.t.owner.token, a.t.org.id, b.hook.id), 404, 'not_found');
  expectError(await deliveriesRes(a.t.owner.token, a.t.org.id, b.hook.id), 404, 'not_found');
  expectError(await listWebhooks(a.t.owner.token, b.t.org.id), 404, 'not_found');
  // a user who owns both orgs still cannot reach B's webhook through A
  const both = await register();
  const o1 = await createOrg(both.token);
  const o2 = await createOrg(both.token);
  const h2 = await createWebhook(both.token, o2.org.id, good());
  expectStatus(h2, 201);
  expectError(await deleteWebhook(both.token, o1.org.id, h2.body.webhook.id), 404, 'not_found');
  expectError(await deliveriesRes(both.token, o1.org.id, h2.body.webhook.id), 404, 'not_found');
  expectStatus(await deliveriesRes(both.token, o2.org.id, h2.body.webhook.id), 200);
  // B's webhook survived
  assert.equal((await listWebhooks(b.t.owner.token, b.t.org.id)).body.items.length, 1);
});

test('T08-24 DELETE: 204, then 404; unknown and malformed ids 404; the webhook leaves the list and deliveries 404s', async () => {
  const { t, hook } = await withHook();
  expectStatus(await deleteWebhook(t.owner.token, t.org.id, hook.id), 204);
  expectError(await deleteWebhook(t.owner.token, t.org.id, hook.id), 404, 'not_found');
  expectError(await deleteWebhook(t.owner.token, t.org.id, '00000000-0000-4000-8000-000000000000'), 404, 'not_found');
  expectError(await deleteWebhook(t.owner.token, t.org.id, 'not-a-uuid'), 404, 'not_found');
  expectError(await deliveriesRes(t.owner.token, t.org.id, hook.id), 404, 'not_found');
  assert.equal((await listWebhooks(t.owner.token, t.org.id)).body.items.length, 0);
});

test('T08-59 malformed create bodies: 400 or 413, never 500; no prototype pollution; the route still works after', async () => {
  const t = await setupTenant();
  const post = (o: { raw?: string; body?: unknown; contentType?: string }) => api('POST', hooksPath(t.org.id), { token: t.owner.token, ...o });
  const bodies: [string, Awaited<ReturnType<typeof post>>][] = [
    ['bad json', await post({ raw: '{"url": ', contentType: 'application/json' })],
    ['null', await post({ raw: 'null', contentType: 'application/json' })],
    ['array', await post({ raw: '[]', contentType: 'application/json' })],
    ['string', await post({ raw: '"x"', contentType: 'application/json' })],
    ['empty body', await post({ raw: '', contentType: 'application/json' })],
    ['text/plain', await post({ raw: JSON.stringify(good()), contentType: 'text/plain' })],
    ['NUL in url', await post({ body: { url: 'https://8.8.8.8/a\u0000b', events: ['order.paid'] } })],
    ['2 MB url', await post({ body: { url: 'https://8.8.8.8/' + 'a'.repeat(2 * 1024 * 1024), events: ['order.paid'] } })],
    ['10k events', await post({ body: { url: OK_URL, events: Array.from({ length: 10_000 }, () => 'order.paid') } })],
  ];
  for (const [name, r] of bodies) assert.ok(r.status === 400 || r.status === 413 || r.status === 415, `${name}: expected 4xx, got ${r.status} ${r.text.slice(0, 200)}`);
  const proto = await post({ raw: `{"url":"${OK_URL}","events":["order.paid"],"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}}}`, contentType: 'application/json' });
  assert.ok(proto.status === 201 || proto.status === 400, `__proto__ body: got ${proto.status} ${proto.text.slice(0, 200)}`);
  assert.equal(({} as any).polluted, undefined);
  const after = await post({ body: good() });
  expectStatus(after, 201);
  assert.ok(!('polluted' in after.body.webhook));
});
