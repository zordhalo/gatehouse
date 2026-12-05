import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, newToken, verifyPassword } from './password.ts';

test('PW hash round trip, tamper and malformed', async () => {
  const h = await hashPassword(' pässwörd😀 ', 10);
  assert.match(h, /^scrypt\$10\$8\$1\$[\w-]{22}\$[\w-]{43}$/);
  assert.equal(await verifyPassword(' pässwörd😀 ', h), true);
  assert.equal(await verifyPassword('pässwörd😀', h), false);
  assert.notEqual(await hashPassword('x'.repeat(10), 10), await hashPassword('x'.repeat(10), 10));
  for (const bad of ['', 'scrypt', h.replace('$10$', '$30$'), h.replace('$8$1$', '$99$1$'), h + '$x', h.slice(0, -2) + 'AA'])
    assert.equal(await verifyPassword(' pässwörd😀 ', bad), false);
});

test('TK token shape and uniqueness', () => {
  const ts = new Set(Array.from({ length: 1000 }, newToken));
  assert.equal(ts.size, 1000);
  for (const t of ts) assert.match(t, /^[A-Za-z0-9_-]{43}$/);
});
