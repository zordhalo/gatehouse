import { randomBytes } from 'node:crypto';

// Opaque ids: prefix + 128 random bits. Ordering never comes from ids (lists use a hidden seq column).
export type Prefix = 'usr' | 'org' | 'evt' | 'tt' | 'ord' | 'tkt' | 'wh' | 'whe' | 'rf' | 'led' | 'tm' | 'pc';
export const newId = (prefix: Prefix) => `${prefix}_${randomBytes(16).toString('hex')}`;
export const ID_RE = /^[a-z]{2,4}_[0-9a-f]{32}$/;
export const isId = (s: unknown, prefix?: Prefix): s is string =>
  typeof s === 'string' && ID_RE.test(s) && (!prefix || s.startsWith(prefix + '_'));
/** Ticket code: 192 random bits, URL-safe. */
export const newTicketCode = () => randomBytes(24).toString('base64url');
