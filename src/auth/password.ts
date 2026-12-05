// scrypt hashes in a self-describing format: scrypt$<log2N>$<r>$<p>$<salt>$<hash> (base64url).
// Async scrypt runs on the libuv threadpool, never inside a DB transaction.
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const run = (pw: Buffer, salt: Buffer, N: number, r: number, p: number) =>
  new Promise<Buffer>((res, rej) =>
    scrypt(pw, salt, 32, { N, r, p, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? rej(e) : res(k))));

export async function hashPassword(pw: string, log2N = 14): Promise<string> {
  const salt = randomBytes(16);
  const k = await run(Buffer.from(pw, 'utf8'), salt, 2 ** log2N, 8, 1);
  return `scrypt$${log2N}$8$1$${salt.toString('base64url')}$${k.toString('base64url')}`;
}

/** Never throws; a malformed or out-of-bounds stored hash is simply false. */
export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, s, h, extra] = stored.split('$');
  const log2N = Number(n), R = Number(r), P = Number(p);
  if (alg !== 'scrypt' || extra !== undefined || !s || !h) return false;
  if (!Number.isInteger(log2N) || log2N < 10 || log2N > 17 || !Number.isInteger(R) || R < 1 || R > 16 || !Number.isInteger(P) || P < 1 || P > 16) return false;
  try {
    const want = Buffer.from(h, 'base64url');
    const got = await run(Buffer.from(pw, 'utf8'), Buffer.from(s, 'base64url'), 2 ** log2N, R, P);
    return got.length === want.length && timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

/** Unknown emails verify against this so login timing doesn't reveal which emails exist. */
export const makeDummyHash = (log2N = 14) => hashPassword(randomBytes(16).toString('hex'), log2N);

export const newToken = () => randomBytes(32).toString('base64url'); // 43 chars
export const hashToken = (t: string) => createHash('sha256').update(t).digest();
