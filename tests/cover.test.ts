// Step 07 black-box rows T07-33..42: cover images (T07-41 needs a stack restart and is skipped). Fresh tenant per test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, cancelEvent, createEvent, createTicketType, expectError, expectStatus, publishedEvent, register, setupTenant, psql } from './helpers.ts';
import { PNG_HEAD, evPath, getCover, gif, html, jpeg, pdf, png, putCover, sameBytes, svg, webp } from './checkin-helpers.ts';

async function base() {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 0, quantity: 10 });
  return { t, event, tt };
}
const orgEvent = async (t: Awaited<ReturnType<typeof setupTenant>>, id: string) =>
  (await api('GET', `/orgs/${t.org.id}/events/${id}`, { token: t.owner.token })).body.event;
const pubEvent = async (id: string) => (await api('GET', `/events/${id}`)).body.event;
const coverRows = (id: string) => psql(`select count(*) from event_covers where event_id='${id}'`);
const text5 = (n: number) => new Uint8Array(n).fill(0x61);
const pngOfSize = (n: number) => png(n);

test('T07-33 PNG upload round trip: public bytes, headers, cover_url on org and public event objects', async () => {
  const f = await base();
  assert.equal((await orgEvent(f.t, f.event.id)).cover_url, null);
  assert.equal((await pubEvent(f.event.id)).cover_url, null);
  expectError(await api('GET', `/events/${f.event.id}/cover`), 404, 'not_found');
  const bytes = png(2048);
  const r = await putCover(f.t.owner.token, f.t.org.id, f.event.id, { bytes, filename: 'cover.png', type: 'image/png' });
  expectStatus(r, 200);
  assert.deepEqual(r.body, { cover_url: `/api/events/${f.event.id}/cover` });
  const g = await getCover(f.event.id);
  assert.equal(g.status, 200);
  assert.ok(sameBytes(g.bytes, bytes), 'served bytes identical to upload');
  assert.equal(g.headers.get('content-type'), 'image/png');
  assert.equal(g.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await orgEvent(f.t, f.event.id)).cover_url, `/api/events/${f.event.id}/cover`);
  assert.equal((await pubEvent(f.event.id)).cover_url, `/api/events/${f.event.id}/cover`);
  const list = await api('GET', `/orgs/${f.t.org.id}/events`, { token: f.t.owner.token });
  assert.equal(list.body.items.find((e: any) => e.id === f.event.id).cover_url, `/api/events/${f.event.id}/cover`);
});

test('T07-34 JPEG upload is served as image/jpeg', async () => {
  const f = await base();
  const bytes = jpeg(2048);
  expectStatus(await putCover(f.t.staff.token, f.t.org.id, f.event.id, { bytes, filename: 'c.jpg', type: 'image/jpeg' }), 200);
  const g = await getCover(f.event.id);
  assert.equal(g.status, 200);
  assert.equal(g.headers.get('content-type'), 'image/jpeg');
  assert.ok(sameBytes(g.bytes, bytes));
});

test('T07-35 type comes from the bytes only: spoofed GIF/SVG/HTML/WebP/PDF are 400, a real PNG named .txt is accepted', async () => {
  const f = await base();
  for (const [label, bytes] of [['gif', gif()], ['svg', svg()], ['html', html()], ['webp', webp()], ['pdf', pdf()]] as const) {
    const r = await putCover(f.t.owner.token, f.t.org.id, f.event.id, { bytes, filename: 'x.png', type: 'image/png' });
    expectError(r, 400, 'unsupported_media_type');
    assert.equal(coverRows(f.event.id), '0', `${label} must not be stored`);
  }
  expectError(await api('GET', `/events/${f.event.id}/cover`), 404, 'not_found');
  const real = png(1024);
  expectStatus(await putCover(f.t.owner.token, f.t.org.id, f.event.id, { bytes: real, filename: 'x.txt', type: 'text/plain' }), 200);
  const g = await getCover(f.event.id);
  assert.equal(g.headers.get('content-type'), 'image/png');
  assert.ok(sameBytes(g.bytes, real));
  // a polyglot (PNG magic then HTML) passes the sniff but is still served as an inert image type
  const poly = new Uint8Array([...PNG_HEAD, ...new TextEncoder().encode('<html><script>alert(1)</script></html>')]);
  expectStatus(await putCover(f.t.owner.token, f.t.org.id, f.event.id, { bytes: poly, filename: 'p.html', type: 'text/html' }), 200);
  const pg = await getCover(f.event.id);
  assert.equal(pg.headers.get('content-type'), 'image/png');
  assert.equal(pg.headers.get('x-content-type-options'), 'nosniff');
});

test('T07-36 degenerate uploads: empty, no file, wrong field, not multipart, truncated signatures', async () => {
  const f = await base();
  const path = evPath(f.t.org.id, f.event.id) + '/cover';
  const tok = f.t.owner.token;
  // An empty file is not a PNG or JPEG: spec "anything else returns 400 unsupported_media_type" (steps 5-7 gate S2).
  expectError(await putCover(tok, f.t.org.id, f.event.id, { bytes: new Uint8Array(0), filename: 'e.png', type: 'image/png' }), 400, 'unsupported_media_type');
  const noFile = new FormData(); noFile.append('note', 'hi');
  expectError(await api('PUT', path, { token: tok, raw: noFile }), 400, 'validation_error');
  expectError(await putCover(tok, f.t.org.id, f.event.id, { bytes: png(100), field: 'image', filename: 'x.png', type: 'image/png' }), 400, 'validation_error');
  expectError(await api('PUT', path, { token: tok, body: { file: 'x' } }), 400, 'validation_error');
  expectError(await api('PUT', path, { token: tok, raw: png(100), contentType: 'image/png' }), 400, 'validation_error');
  expectError(await putCover(tok, f.t.org.id, f.event.id, { bytes: new Uint8Array(PNG_HEAD.slice(0, 7)), filename: 'x.png', type: 'image/png' }), 400, 'unsupported_media_type');
  expectError(await putCover(tok, f.t.org.id, f.event.id, { bytes: new Uint8Array([0xff, 0xd8]), filename: 'x.jpg', type: 'image/jpeg' }), 400, 'unsupported_media_type');
  assert.equal(coverRows(f.event.id), '0');
});

test('T07-37 size limits: exactly 5,242,880 ok; +1, 6 MB of junk, and a second file are 413', async () => {
  const f = await base();
  const exact = pngOfSize(5_242_880);
  expectStatus(await putCover(f.t.owner.token, f.t.org.id, f.event.id, { bytes: exact, filename: 'big.png', type: 'image/png' }), 200);
  const g = await getCover(f.event.id);
  assert.equal(g.bytes.length, 5_242_880);
  expectError(await putCover(f.t.owner.token, f.t.org.id, f.event.id, { bytes: pngOfSize(5_242_881), filename: 'big.png', type: 'image/png' }), 413, 'payload_too_large');
  expectError(await putCover(f.t.owner.token, f.t.org.id, f.event.id, { bytes: text5(6 * 1024 * 1024), filename: 'big.bin', type: 'application/octet-stream' }), 413, 'payload_too_large');
  expectError(await putCover(f.t.owner.token, f.t.org.id, f.event.id, { bytes: png(100), second: png(100), filename: 'a.png', type: 'image/png' }), 413, 'payload_too_large');
  const after = await getCover(f.event.id);
  assert.ok(sameBytes(after.bytes, exact), 'failed uploads left the stored cover alone');
});

test('T07-38 a new upload replaces the old cover', async () => {
  const f = await base();
  const a = png(1500);
  const b = jpeg(2500);
  expectStatus(await putCover(f.t.owner.token, f.t.org.id, f.event.id, { bytes: a, filename: 'a.png', type: 'image/png' }), 200);
  assert.ok(sameBytes((await getCover(f.event.id)).bytes, a));
  expectStatus(await putCover(f.t.owner.token, f.t.org.id, f.event.id, { bytes: b, filename: 'b.jpg', type: 'image/jpeg' }), 200);
  const g = await getCover(f.event.id);
  assert.equal(g.headers.get('content-type'), 'image/jpeg');
  assert.ok(sameBytes(g.bytes, b));
  assert.equal(coverRows(f.event.id), '1');
  assert.equal((await orgEvent(f.t, f.event.id)).cover_url, `/api/events/${f.event.id}/cover`);
});

test('T07-39 public GET: only published events with a cover; draft, cancelled, no cover, unknown, malformed are 404', async () => {
  const f = await base();
  const draft = await createEvent(f.t.owner.token, f.t.org.id);
  await createTicketType(f.t.owner.token, f.t.org.id, draft.id);
  expectStatus(await putCover(f.t.owner.token, f.t.org.id, draft.id, { bytes: png(300), filename: 'd.png', type: 'image/png' }), 200);
  expectError(await api('GET', `/events/${draft.id}/cover`), 404, 'not_found');
  assert.equal((await orgEvent(f.t, draft.id)).cover_url, `/api/events/${draft.id}/cover`, 'members still see cover_url on a draft');
  const cancelled = await publishedEvent(f.t.owner.token, f.t.org.id, { price_cents: 0, quantity: 5 });
  expectStatus(await putCover(f.t.owner.token, f.t.org.id, cancelled.event.id, { bytes: png(300), filename: 'c.png', type: 'image/png' }), 200);
  assert.equal((await getCover(cancelled.event.id)).status, 200);
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, cancelled.event.id), 200);
  expectError(await api('GET', `/events/${cancelled.event.id}/cover`), 404, 'not_found');
  expectError(await api('GET', `/events/${f.event.id}/cover`), 404, 'not_found');
  for (const id of [`evt_${'0'.repeat(32)}`, 'evt_abc', '..%2F', '%00', 'x'.repeat(300)]) expectError(await api('GET', `/events/${id}/cover`), 404, 'not_found');
  expectStatus(await putCover(f.t.owner.token, f.t.org.id, f.event.id, { bytes: png(300), filename: 'p.png', type: 'image/png' }), 200);
  const anon = await getCover(f.event.id);
  assert.equal(anon.status, 200, 'no token needed');
  const junk = await api('GET', `/events/${f.event.id}/cover`, { headers: { authorization: 'garbage' } });
  assert.equal(junk.status, 200, 'a bad token on a public route is ignored');
});

test('T07-40 PUT access and state, including 404/401 over 413', async () => {
  const t = await setupTenant();
  const buyer = await register();
  const draft = await createEvent(t.owner.token, t.org.id);
  await createTicketType(t.owner.token, t.org.id, draft.id);
  const img = { bytes: png(500), filename: 'x.png', type: 'image/png' };
  expectStatus(await putCover(t.staff.token, t.org.id, draft.id, img), 200);
  expectStatus(await putCover(t.owner.token, t.org.id, draft.id, img), 200);
  expectError(await putCover(buyer.token, t.org.id, draft.id, img), 404, 'not_found');
  expectError(await putCover(t.outsider.token, t.org.id, draft.id, img), 404, 'not_found');
  expectError(await putCover(undefined, t.org.id, draft.id, img), 401, 'unauthenticated');
  const t2 = await setupTenant();
  expectError(await putCover(t2.owner.token, t2.org.id, draft.id, img), 404, 'not_found');
  const big = { bytes: new Uint8Array(6 * 1024 * 1024).fill(0x61), filename: 'big.bin', type: 'application/octet-stream' };
  expectError(await putCover(t.outsider.token, t.org.id, draft.id, big), 404, 'not_found');
  expectError(await putCover(undefined, t.org.id, draft.id, big), 401, 'unauthenticated');
  const two = { bytes: new Uint8Array(2 * 1024 * 1024).fill(0x61), filename: 'two.bin', type: 'application/octet-stream' };
  expectError(await putCover(t.outsider.token, t.org.id, draft.id, two), 404, 'not_found');
  const cancelled = await publishedEvent(t.owner.token, t.org.id, { price_cents: 0, quantity: 5 });
  expectStatus(await cancelEvent(t.owner.token, t.org.id, cancelled.event.id), 200);
  expectError(await putCover(t.owner.token, t.org.id, cancelled.event.id, img), 409, 'event_cancelled');
});

test('T07-42 hostile filenames: upload works, the name is never stored, echoed or used', async () => {
  const f = await base();
  for (const filename of ['../../etc/passwd.png', '..\\..\\windows\\x.png', 'n'.repeat(300) + '.png', '<script>alert(1)</script>.png']) {
    const bytes = png(700);
    const r = await putCover(f.t.owner.token, f.t.org.id, f.event.id, { bytes, filename, type: 'image/png' });
    expectStatus(r, 200);
    assert.deepEqual(Object.keys(r.body), ['cover_url']);
    assert.ok(!r.text.includes('passwd') && !r.text.includes('script'), 'filename echoed');
    assert.ok(sameBytes((await getCover(f.event.id)).bytes, bytes));
  }
  const cols = psql(`select string_agg(column_name, ',') from information_schema.columns where table_name='event_covers'`);
  assert.ok(!/file|name/i.test(cols), `event_covers must not store a filename: ${cols}`);
  const g = await getCover(f.event.id);
  assert.ok(!(g.headers.get('content-disposition') ?? '').includes('passwd'));
});

test('T07-42b a NUL byte in the filename is harmless', async () => {
  const f = await base();
  const r = await putCover(f.t.owner.token, f.t.org.id, f.event.id, { bytes: png(700), filename: 'a\u0000b.png', type: 'image/png' });
  assert.ok(r.status === 200 || r.status === 400, `NUL filename must not 5xx, got ${r.status}`);
  assert.ok(r.status < 500);
});

// Steps 5-7 gate B1: malformed multipart is 400 (or 413 for limits), never 500, on both file routes.
test('GATE-B1 malformed multipart bodies never 500 on cover or import', async () => {
  const f = await base();
  const tok = f.t.owner.token;
  const routes = [['PUT', evPath(f.t.org.id, f.event.id) + '/cover'], ['POST', evPath(f.t.org.id, f.event.id) + '/attendees/import']] as const;
  const b = 'XyZbound';
  const fields = Array.from({ length: 11 }, (_, i) => `--${b}\r\nContent-Disposition: form-data; name="f${i}"\r\n\r\nv\r\n`).join('') + `--${b}--\r\n`;
  const truncated = `--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n\x89PNG`;
  const cases: [string, string][] = [
    [`multipart/form-data; boundary=${b}`, fields],
    ['multipart/form-data', `--${b}\r\n\r\nx\r\n--${b}--\r\n`],
    [`multipart/form-data; boundary=${'a'.repeat(500)}`, `--${'a'.repeat(500)}\r\n\r\nx\r\n`],
    [`multipart/form-data; boundary=${b}`, truncated],
  ];
  for (const [method, path] of routes) {
    for (const [contentType, raw] of cases) {
      const r = await api(method, path, { token: tok, raw, contentType });
      assert.ok(r.status === 400 || r.status === 413, `${method} ${path} ${contentType.slice(0, 40)} -> ${r.status} ${r.text}`);
    }
  }
});
