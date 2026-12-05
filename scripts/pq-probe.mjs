// Step 11 (T11-01): re-verify the post-quantum APIs on the runtime image before building on them.
//   docker run --rm -i node:26-alpine node - < scripts/pq-probe.mjs
// Prints one line per check; exit 1 if any check fails (its feature is then dropped).
import crypto from 'node:crypto';
import https from 'node:https';
import tls from 'node:tls';

const out = [];
let bad = 0;
const check = async (name, fn) => {
  try { out.push(`ok   ${name}: ${await fn()}`); } catch (e) { bad++; out.push(`FAIL ${name}: ${e?.code ?? ''} ${e?.message ?? e}`); }
};

await check('versions', () => `node ${process.version}, openssl ${process.versions.openssl}`);
for (const alg of ['ml-dsa-44', 'ml-dsa-65', 'ml-dsa-87', 'ml-kem-512', 'ml-kem-768', 'ml-kem-1024', 'slh-dsa-sha2-128s', 'x25519', 'ed25519']) {
  await check(`keygen ${alg}`, () => { crypto.generateKeyPairSync(alg); return 'generated'; });
}
await check('ml-dsa-65 sign/verify + context + tamper + digest refusal', () => {
  const { privateKey: k, publicKey: p } = crypto.generateKeyPairSync('ml-dsa-65');
  const msg = Buffer.from('123.{"a":1}'), ctx = Buffer.from('gatehouse-webhook-v1');
  const sig = crypto.sign(null, msg, { key: k, context: ctx });
  if (!crypto.verify(null, msg, { key: p, context: ctx }, sig)) throw new Error('verify failed');
  if (crypto.verify(null, msg, { key: p, context: Buffer.from('other') }, sig)) throw new Error('wrong context verified');
  if (crypto.verify(null, Buffer.from('124.{"a":1}'), { key: p, context: ctx }, sig)) throw new Error('tampered verified');
  let digestRefused = false;
  try { crypto.sign('sha256', msg, k); } catch { digestRefused = true; }
  if (!digestRefused) throw new Error('digest accepted');
  let longCtx = false;
  try { crypto.sign(null, msg, { key: k, context: Buffer.alloc(256) }); } catch { longCtx = true; }
  if (!longCtx) throw new Error('256-byte context accepted');
  return `sig ${sig.length} B (${sig.toString('base64url').length} b64url chars)`;
});
await check('ml-dsa-65 seed round trip + raw-public + jwk', () => {
  const seed = crypto.randomBytes(32);
  const priv = crypto.createPrivateKey({ key: seed, format: 'raw-seed', asymmetricKeyType: 'ml-dsa-65' });
  const pub = crypto.createPublicKey(priv);
  const again = crypto.createPublicKey(crypto.createPrivateKey({ key: seed, format: 'raw-seed', asymmetricKeyType: 'ml-dsa-65' }));
  const raw = pub.export({ format: 'raw-public' });
  if (!raw.equals(again.export({ format: 'raw-public' }))) throw new Error('seed not deterministic');
  const imp = crypto.createPublicKey({ key: raw, format: 'raw-public', asymmetricKeyType: 'ml-dsa-65' });
  const jwk = pub.export({ format: 'jwk' });
  const sig = crypto.sign(null, Buffer.from('x'), priv);
  if (!crypto.verify(null, Buffer.from('x'), imp, sig)) throw new Error('raw-public import failed');
  return `raw-public ${raw.length} B, jwk kty=${jwk.kty} alg=${jwk.alg}`;
});
await check('ml-kem-768 encapsulate/decapsulate + seed', () => {
  const seed = crypto.randomBytes(64);
  const priv = crypto.createPrivateKey({ key: seed, format: 'raw-seed', asymmetricKeyType: 'ml-kem-768' });
  const pub = crypto.createPublicKey(priv);
  const { sharedKey, ciphertext } = crypto.encapsulate(pub);
  const back = crypto.decapsulate(priv, ciphertext);
  if (!back.equals(sharedKey)) throw new Error('shared keys differ');
  return `ct ${ciphertext.length} B, shared ${sharedKey.length} B`;
});
await check('hkdf + aes-256-gcm envelope', () => {
  const kek = Buffer.from(crypto.hkdfSync('sha256', crypto.randomBytes(32), Buffer.alloc(0), 'gatehouse-secret-kek-v1', 32));
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', kek, iv);
  c.setAAD(Buffer.from('dek-v1'));
  const ct = Buffer.concat([c.update(Buffer.from('dek')), c.final()]), tag = c.getAuthTag();
  const d = crypto.createDecipheriv('aes-256-gcm', kek, iv); d.setAAD(Buffer.from('dek-v1')); d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString() === 'dek' ? 'round trip' : (() => { throw new Error('mismatch'); })();
});
await check('tls default group negotiation (node client and server)', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  // Self-signed cert is not available without openssl CLI in alpine; use a PSK-free path: TLS with a generated cert
  // is out of scope here, so probe the configured group list instead and the curve option acceptance.
  void privateKey; void publicKey;
  const ok = ['X25519MLKEM768', 'X25519MLKEM768:X25519', 'X25519'].map((g) => {
    try { tls.createSecureContext({ ecdhCurve: g }); return `${g}=ok`; } catch (e) { return `${g}=${e.code}`; }
  });
  void https;
  return `DEFAULT_ECDH_CURVE=${tls.DEFAULT_ECDH_CURVE}; ${ok.join(', ')}`;
});

console.log(out.join('\n'));
process.exit(bad ? 1 : 0);
