// Hand-rolled body validation. Handlers call these AFTER their 404/403 checks, so a bad body on a
// resource the caller can't see is still 404. Wrong types never coerce; NUL bytes are rejected.
import { AppError, validation } from '../errors.ts';

declare const Temporal: any;

export const BAD_BODY = Symbol('bad-body');

/** The request body as a plain object, or 400. Unknown fields are ignored (never bound). */
export function bodyObject(body: unknown): Record<string, unknown> {
  if (body === BAD_BODY) throw validation('Malformed request body');
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) throw validation('Body must be a JSON object');
  return body as Record<string, unknown>;
}

type Opt = { optional?: boolean };

export function str(o: Record<string, unknown>, k: string, opts: Opt & { min?: number; max?: number; err?: AppError } = {}): string | undefined {
  const v = o[k];
  if (v === undefined && opts.optional) return undefined;
  const bad = opts.err ?? validation(`${k} is invalid`);
  if (typeof v !== 'string') throw bad;
  if (v.includes('\u0000') || !v.isWellFormed()) throw bad; // lone surrogates would store as U+FFFD
  // Lengths count code points (like Postgres char_length), so one emoji is one character.
  const n = v.length > 4 * (opts.max ?? 1000) ? Infinity : [...v].length;
  if (n < (opts.min ?? 1) || n > (opts.max ?? 1000)) throw bad;
  return v;
}

export function int(o: Record<string, unknown>, k: string, opts: Opt & { min: number; max: number }): number | undefined {
  const v = o[k];
  if (v === undefined && opts.optional) return undefined;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < opts.min || v > opts.max) throw validation(`${k} is invalid`);
  return v;
}

/** UTC timestamp string (offset required), or null when explicitly null and nullable. */
export function instant(o: Record<string, unknown>, k: string, opts: Opt & { nullable?: boolean } = {}): Date | null | undefined {
  const v = o[k];
  if (v === undefined && opts.optional) return undefined;
  if (v === null && opts.nullable) return null;
  if (typeof v !== 'string' || v.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) {
    throw validation(`${k} must be an ISO 8601 timestamp with offset`);
  }
  try {
    if (v[16] === ":" && Number(v.slice(17, 19)) > 59) throw new Error("leap second"); // Temporal maps :60 to :59
    const ms = Temporal.Instant.from(v).epochMilliseconds; // rejects Feb 30, 24:00
    if (ms > 253402300799999) throw new Error('past 9999-12-31Z'); // would serialize as +010000-...
    return new Date(ms);
  } catch {
    throw validation(`${k} is invalid`);
  }
}

export const isoZ = (d: Date | string | null | undefined) => (d == null ? null : new Date(d).toISOString());

// ASCII-only (D51): lower() is deterministic and there are no homograph or normalisation cases.
export const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
export function email(o: Record<string, unknown>, k = 'email'): string {
  const v = str(o, k, { max: 254 })!;
  if (!EMAIL.test(v)) throw validation(`${k} is invalid`);
  return v.toLowerCase();
}

/** Query string: one string value or undefined; arrays and NUL are 400. */
export function queryStr(q: unknown, k: string, max = 200): string | undefined {
  const v = (q as Record<string, unknown> | undefined)?.[k];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.length > max || v.includes('\u0000')) throw validation(`${k} is invalid`);
  return v;
}

/** 1..200 code points with at least one non-space character. */
export function name(o: Record<string, unknown>, k = 'name', optional = false): string | undefined {
  const v = str(o, k, { max: 200, optional });
  if (v !== undefined && !/\S/.test(v)) throw validation(`${k} is invalid`);
  return v;
}
