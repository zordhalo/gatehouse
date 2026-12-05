import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { kidOf, pqVerify, signerFromSeed, TICKET_CTX, ticketProofInput, WEBHOOK_CTX } from './pq.ts';

const seed = Buffer.alloc(32, 7);

test('T11-06 sign/verify round trip; wrong context, flipped message or signature bit fails', async () => {
  const s = signerFromSeed(seed);
  const msg = Buffer.from('1700000000.{"id":"whe_1"}');
  const sig = await s.sign(WEBHOOK_CTX, msg);
  assert.equal(sig.length, 3309);
  assert.ok(pqVerify(s.publicRaw, WEBHOOK_CTX, msg, sig));
  assert.ok(!pqVerify(s.publicRaw, TICKET_CTX, msg, sig), 'domain separation: a webhook signature is not a ticket proof');
  const m2 = Buffer.from(msg); m2[0]! ^= 1;
  assert.ok(!pqVerify(s.publicRaw, WEBHOOK_CTX, m2, sig));
  const s2 = Buffer.from(sig); s2[10]! ^= 1;
  assert.ok(!pqVerify(s.publicRaw, WEBHOOK_CTX, msg, s2));
});

test('T11-07/08 context over 255 bytes throws; a digest algorithm is refused for ML-DSA', async () => {
  const s = signerFromSeed(seed);
  await assert.rejects(s.sign(Buffer.alloc(256), Buffer.from('x')));
  const priv = crypto.createPrivateKey({ key: seed, format: 'raw-seed', asymmetricKeyType: 'ml-dsa-65' } as any);
  assert.throws(() => crypto.sign('sha256', Buffer.from('x'), priv));
});

test('T11-09 seed-derived key and kid are stable; another seed differs; bad seed length is refused', () => {
  const a = signerFromSeed(seed), b = signerFromSeed(Buffer.from(seed)), c = signerFromSeed(Buffer.alloc(32, 8));
  assert.ok(a.publicRaw.equals(b.publicRaw));
  assert.equal(a.kid, b.kid);
  assert.equal(a.kid, kidOf(a.publicRaw));
  assert.match(a.kid, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(a.kid, c.kid);
  assert.equal(a.publicRaw.length, 1952);
  assert.throws(() => signerFromSeed(Buffer.alloc(31)));
});

test('ticket proof input binds ticket, event and a hash of the code, never the code itself', () => {
  const input = ticketProofInput({ id: 'tkt_1', event_id: 'evt_1', code: 'SECRETCODE' }).toString();
  assert.ok(input.startsWith('gatehouse-ticket-v1|tkt_1|evt_1|'));
  assert.ok(!input.includes('SECRETCODE'));
  assert.ok(input.endsWith(crypto.createHash('sha256').update('SECRETCODE').digest('hex')));
});
