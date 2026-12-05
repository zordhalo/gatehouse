import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { box, seal, secretOf } from './secretbox.ts';

box.dek = crypto.randomBytes(32);

test('T11-37/38 seal and open round trip; plaintext rows (before the flag) still read', () => {
  const enc = seal('wh_a', 'whsec_abc');
  assert.ok(!enc.toString('latin1').includes('whsec_abc'), 'no plaintext in the sealed bytes');
  assert.equal(secretOf({ id: 'wh_a', secret: 'enc:v1', secret_enc: enc }), 'whsec_abc');
  assert.equal(secretOf({ id: 'wh_b', secret: 'whsec_plain', secret_enc: null }), 'whsec_plain');
  // gate C3: the marker without sealed bytes is unreadable, never used as an HMAC key
  assert.throws(() => secretOf({ id: 'wh_c', secret: 'enc:v1', secret_enc: null }), { code: 'SECRET_UNREADABLE' });
});

test('T11-39 tamper or swap between webhooks fails closed with SECRET_UNREADABLE', () => {
  const a = seal('wh_a', 'whsec_a'), b = seal('wh_b', 'whsec_b');
  const flipped = Buffer.from(a); flipped[flipped.length - 1]! ^= 1;
  assert.throws(() => secretOf({ id: 'wh_a', secret: 'enc:v1', secret_enc: flipped }), { code: 'SECRET_UNREADABLE' });
  assert.throws(() => secretOf({ id: 'wh_a', secret: 'enc:v1', secret_enc: b }), { code: 'SECRET_UNREADABLE' }, 'AAD binds to the webhook id');
  const saved = box.dek;
  box.dek = crypto.randomBytes(32); // wrong key (wrong seed)
  assert.throws(() => secretOf({ id: 'wh_a', secret: 'enc:v1', secret_enc: a }), { code: 'SECRET_UNREADABLE' });
  box.dek = saved;
});

test('T11-43 10,000 seals use 10,000 distinct IVs', () => {
  const ivs = new Set<string>();
  for (let i = 0; i < 10_000; i++) ivs.add(seal('wh_x', 's').subarray(0, 12).toString('hex'));
  assert.equal(ivs.size, 10_000);
});
