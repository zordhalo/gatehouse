// Step 11 (d): webhook secrets encrypted at rest. AES-256-GCM with a 256-bit DEK; the DEK is wrapped with a KEK derived
// from an ML-KEM-768 (FIPS 203) shared secret: KEK = HKDF-SHA256(sharedKey, salt = empty, info = 'gatehouse-secret-kek-v1').
// Honest framing (docs/POST-QUANTUM.md): AES-256-GCM gives the protection against a DB dump; the KEM layer separates DEK
// custody from the DB and gives algorithm agility. The decapsulation key lives in the same process.
import crypto from 'node:crypto';
import type { Sql } from '../db.ts';

const CT_LEN = 1088, IV_LEN = 12, TAG_LEN = 16, DEK_LEN = 32;
const DEK_AAD = Buffer.from('dek-v1');
export const ENC_MARKER = 'enc:v1'; // what the NOT NULL `secret` column holds for encrypted rows (no plaintext, no schema loosening)

export const box: { dek: Buffer | null; encryptNew: boolean } = { dek: null, encryptNew: false };

const kek = (sharedKey: Buffer) => Buffer.from(crypto.hkdfSync('sha256', sharedKey, Buffer.alloc(0), 'gatehouse-secret-kek-v1', 32));

function gcm(key: Buffer, iv: Buffer, aad: Buffer, plain: Buffer) {
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { ct, tag: c.getAuthTag() };
}
function ungcm(key: Buffer, iv: Buffer, aad: Buffer, ct: Buffer, tag: Buffer) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(aad);
  d.setAuthTag(tag); // the tag is verified by final(): nothing is used before authentication
  return Buffer.concat([d.update(ct), d.final()]);
}

/**
 * At boot: with a KEM seed, load (or, when encryption is on, create once) the wrapped DEK and unwrap it into memory.
 * Flag on without a seed fails boot loudly: secrets are never silently stored in plaintext.
 */
export async function initSecretbox(sql: Sql, cfg: { webhookSecretEncryption: boolean; pqKemSeed: Buffer | null }) {
  box.encryptNew = cfg.webhookSecretEncryption;
  if (!cfg.pqKemSeed) {
    if (cfg.webhookSecretEncryption) throw new Error('WEBHOOK_SECRET_ENCRYPTION=on requires GATEHOUSE_PQ_KEM_SEED (64 bytes, base64url)');
    // Gate C3: sealed secrets exist but no key to open them: refuse to boot rather than fail every delivery silently.
    const [sealed] = await sql`select 1 from webhooks where secret_enc is not null limit 1`;
    if (sealed) throw new Error('Encrypted webhook secrets exist: set GATEHOUSE_PQ_KEM_SEED to read them');
    return;
  }
  if (cfg.pqKemSeed.length !== 64) throw new Error('GATEHOUSE_PQ_KEM_SEED must be 64 bytes (base64url)');
  const priv = crypto.createPrivateKey({ key: cfg.pqKemSeed, format: 'raw-seed', asymmetricKeyType: 'ml-kem-768' } as any);
  if (cfg.webhookSecretEncryption) {
    const { sharedKey, ciphertext } = (crypto as any).encapsulate(crypto.createPublicKey(priv));
    const dek = crypto.randomBytes(DEK_LEN), iv = crypto.randomBytes(IV_LEN);
    const { ct, tag } = gcm(kek(sharedKey), iv, DEK_AAD, dek);
    // Two concurrent first boots: one row wins, both then unwrap that row.
    await sql`insert into app_config (key, value) values ('pq_dek_v1', ${Buffer.concat([ciphertext, iv, tag, ct])}::bytea) on conflict (key) do nothing`;
  }
  const [row] = await sql`select value from app_config where key = 'pq_dek_v1'`;
  if (!row) return; // seed set but encryption never used: nothing to unwrap
  const v = Buffer.from(row.value);
  const kemCt = v.subarray(0, CT_LEN), iv = v.subarray(CT_LEN, CT_LEN + IV_LEN);
  const tag = v.subarray(CT_LEN + IV_LEN, CT_LEN + IV_LEN + TAG_LEN), wrapped = v.subarray(CT_LEN + IV_LEN + TAG_LEN);
  try {
    box.dek = ungcm(kek((crypto as any).decapsulate(priv, kemCt)), iv, DEK_AAD, wrapped, tag);
  } catch {
    throw new Error('GATEHOUSE_PQ_KEM_SEED cannot unwrap the stored DEK (wrong seed)');
  }
  // Review gate follow-up to C3: a usable DEK is not enough. If sealed rows exist, the DEK must open one of them;
  // otherwise (DEK row lost or replaced) every such webhook would fail silently forever. Refuse to boot instead.
  const [w] = await sql`select id, secret, secret_enc from webhooks where secret_enc is not null order by id limit 1`;
  if (w) {
    try { secretOf(w as any); } catch {
      throw new Error('Encrypted webhook secrets cannot be opened with the current key (DEK replaced or lost); restore the matching GATEHOUSE_PQ_KEM_SEED and app_config row');
    }
  }
}

/** Seal one webhook secret: iv || tag || ct, bound to the webhook id (AAD) so ciphertexts can't be swapped between rows. */
export function seal(webhookId: string, secret: string): Buffer {
  if (!box.dek) throw new Error('secretbox not initialised');
  const iv = crypto.randomBytes(IV_LEN);
  const { ct, tag } = gcm(box.dek, iv, Buffer.from(webhookId), Buffer.from(secret));
  return Buffer.concat([iv, tag, ct]);
}

/** The signing secret of a webhook row: decrypted when sealed, the plaintext column otherwise (rows from before the flag). */
export function secretOf(w: { id: string; secret: string; secret_enc: Buffer | null }): string {
  if (!w.secret_enc) {
    if (w.secret === ENC_MARKER) throw Object.assign(new Error('secret unreadable'), { code: 'SECRET_UNREADABLE' }); // never sign with the marker
    return w.secret;
  }
  if (!box.dek) throw Object.assign(new Error('secret unreadable'), { code: 'SECRET_UNREADABLE' });
  const b = Buffer.from(w.secret_enc);
  try {
    return ungcm(box.dek, b.subarray(0, IV_LEN), Buffer.from(w.id), b.subarray(IV_LEN + TAG_LEN), b.subarray(IV_LEN, IV_LEN + TAG_LEN)).toString();
  } catch {
    throw Object.assign(new Error('secret unreadable'), { code: 'SECRET_UNREADABLE' });
  }
}
