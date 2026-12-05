// Keyset pagination with HMAC-signed cursors bound to a route tag and a scope (user, org, filter),
// so a cursor can't be forged or replayed on another list. Rows carry a hidden `seq`, never exposed.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { validation } from '../errors.ts';
import type { Sql } from '../db.ts';

export interface PageCtx { key: Buffer; tag: string; scope: string }
export interface Page { limit: number; after: number }

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const scopeHash = (scope: string) => b64(createHash('sha256').update(scope).digest()).slice(0, 16);
const mac = (key: Buffer, payload: string) => createHmac('sha256', key).update(payload).digest();

export function encodeCursor(key: Buffer, tag: string, scope: string, seq: number): string {
  const payload = b64(JSON.stringify({ v: 1, r: tag, s: scopeHash(scope), k: seq }));
  return `${payload}.${b64(mac(key, payload))}`;
}

export function decodeCursor(key: Buffer, token: string, tag: string, scope: string): number | null {
  const [payload, sig, extra] = token.split('.');
  if (!payload || !sig || extra !== undefined) return null;
  const got = Buffer.from(sig, 'base64url');
  const want = mac(key, payload);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const c = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (c.v !== 1 || c.r !== tag || c.s !== scopeHash(scope) || !Number.isSafeInteger(c.k) || c.k < 1) return null;
    return c.k;
  } catch {
    return null;
  }
}

/** limit: default 50, >100 -> 100, <1 or not an integer -> 400. cursor: must be one we issued. */
export function parsePage(query: unknown, p: PageCtx): Page {
  const q = (query ?? {}) as Record<string, unknown>;
  let limit = 50;
  if (q.limit !== undefined) {
    if (typeof q.limit !== 'string' || !/^-?\d{1,400}$/.test(q.limit)) throw validation('limit must be an integer');
    const n = Number(q.limit);
    if (n < 1) throw validation('limit must be at least 1');
    limit = Math.min(n, 100);
  }
  let after = 0;
  if (q.cursor !== undefined) {
    const k = typeof q.cursor === 'string' && q.cursor.length <= 512 ? decodeCursor(p.key, q.cursor, p.tag, p.scope) : null;
    if (k === null) throw validation('Invalid cursor');
    after = k;
  }
  return { limit, after };
}

/** Rows were fetched with `seq > after ORDER BY seq LIMIT limit + 1`. */
export function toPage<T extends { seq: number | string }>(rows: T[], limit: number, p: PageCtx, map: (r: T) => unknown) {
  const more = rows.length > limit;
  const page = more ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page.map(map),
    next_cursor: more && last ? encodeCursor(p.key, p.tag, p.scope, Number(last.seq)) : null,
  };
}

/** The HMAC key is generated on first boot and persisted, so cursors survive restarts. */
export async function loadCursorKey(sql: Sql): Promise<Buffer> {
  await sql`insert into app_config (key, value) values ('cursor_key', ${randomBytes(32)}::bytea) on conflict (key) do nothing`;
  const [row] = await sql`select value from app_config where key = 'cursor_key'`;
  return Buffer.from(row!.value);
}
