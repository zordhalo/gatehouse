import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ID_RE, isId, newId } from './ids.ts';
import { loadConfig } from '../config.ts';

test('T01-54 ids', () => {
  const ids = new Set(Array.from({ length: 10_000 }, () => newId('usr')));
  assert.equal(ids.size, 10_000);
  for (const id of ids) assert.match(id, /^usr_[0-9a-f]{32}$/);
  const h = '0'.repeat(32);
  assert.ok(isId(`usr_${h}`, 'usr'));
  assert.ok(!isId(`org_${h}`, 'usr'));
  for (const s of [`USR_${h}`, `usr_${h.slice(1)}`, `usr_${h}0`, `usr_${h}\n`, `usr_${h}\u0000`, "usr_' or 1=1", `usr_${'٠'.repeat(32)}`]) assert.ok(!ID_RE.test(s), s);
});

test('T01-55/56 config', () => {
  const c = loadConfig({ DATABASE_URL: 'postgres://secret@h/db', WEBHOOK_ALLOWED_HOSTS: ' A.com, b.COM ,,' });
  assert.deepEqual([c.orderHoldSeconds, c.webhookRetryBaseSeconds, c.dbPoolMax, c.port, c.logLevel], [600, 2, 20, 8080, 'info']);
  assert.deepEqual(c.webhookAllowedHosts, ['a.com', 'b.com']);
  assert.deepEqual(loadConfig({ DATABASE_URL: 'x' }).webhookAllowedHosts, []);
  for (const [k, v] of [['ORDER_HOLD_SECONDS', '0'], ['ORDER_HOLD_SECONDS', '-1'], ['ORDER_HOLD_SECONDS', 'abc'], ['ORDER_HOLD_SECONDS', '1.5'], ['SCRYPT_LOG2_N', '30'], ['WEBHOOK_RETRY_BASE_SECONDS', '0']]) {
    assert.throws(() => loadConfig({ DATABASE_URL: 'postgres://secret@h/db', [k!]: v }), (e: any) => e.message.includes(k!) && !e.message.includes('secret'));
  }
  assert.throws(() => loadConfig({}), /DATABASE_URL/);
});
