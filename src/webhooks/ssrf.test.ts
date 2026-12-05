import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkWebhookUrl, guardedLookup, isBlockedIp } from './ssrf.ts';

test('isBlockedIp: private, loopback, metadata, mapped and odd IPv6 are blocked; public is not', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '255.255.255.255', '224.0.0.1', '::1', '::', 'fd00:ec2::254', 'fe80::1', 'fe80::1%eth0', 'ff02::1', '::ffff:127.0.0.1',
    '::ffff:7f00:1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '::127.0.0.1', '2001:db8::1', '2002::1', 'not-an-ip']) {
    assert.equal(isBlockedIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '::ffff:8.8.8.8', '[2a00:1450::1]']) {
    assert.equal(isBlockedIp(ip), false, ip);
  }
});

test('checkWebhookUrl: schemes, userinfo, encoded loopback forms, allow-list, DNS', async () => {
  const pub = async () => [{ address: '93.184.216.34', family: 4 }];
  const priv = async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }];
  for (const u of ['ftp://x.com', 'javascript:alert(1)', 'http://u:p@x.com', 'not a url', 'http://127.0.0.1', 'http://2130706433/',
    'http://0x7f000001', 'http://127.1', 'http://[::1]/', 'http://[::ffff:127.0.0.1]', 'http://localhost:8080', 'http://169.254.169.254/latest']) {
    assert.notEqual(await checkWebhookUrl(u, [], pub), null, u);
  }
  assert.equal(await checkWebhookUrl('https://example.com/hook?x=1', [], pub), null);
  assert.notEqual(await checkWebhookUrl('https://example.com/hook', [], priv), null, 'any private answer rejects');
  assert.equal(await checkWebhookUrl('http://Receiver.Test:9999/x', ['receiver.test'], priv), null, 'allow-listed host');
  assert.equal(await checkWebhookUrl('http://nx.example', [], async () => { throw new Error('ENOTFOUND'); }), null, 'unresolvable accepted');
});

test('guardedLookup: rebinding to a private address fails the connection', async () => {
  let answer = '93.184.216.34';
  const look = guardedLookup([], async () => [{ address: answer, family: 4 }]);
  const run = () => new Promise<any>((res) => look('h.example', {}, (e, a) => res(e ?? a)));
  assert.equal(await run(), '93.184.216.34');
  answer = '127.0.0.1';
  assert.equal((await run()).code, 'EBLOCKED');
});
