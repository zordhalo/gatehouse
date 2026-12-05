// Wall clock in an IANA zone -> UTC instant, via Temporal (built into Node 26).
// Gap (spring forward) -> invalid_local_time; overlap (fall back) -> the earlier instant.
declare const Temporal: any;

export type Conv = { ok: true; utcMs: number } | { ok: false; code: 'validation_error' | 'invalid_local_time' };

const ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/;
const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

/** The input unchanged if it names a zone the runtime knows (it is stored and echoed as sent). */
export function validTimeZone(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 64 || !ZONE.test(input)) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: input });
    return input;
  } catch {
    return null;
  }
}

export function localToUtc(local: unknown, tz: string): Conv {
  if (typeof local !== 'string' || !LOCAL.test(local)) return { ok: false, code: 'validation_error' };
  const y = Number(local.slice(0, 4));
  if (y < 1970 || y > 2200 || Number(local.slice(17, 19) || 0) > 59) return { ok: false, code: 'validation_error' }; // Temporal maps :60 to :59
  let pdt: any;
  try {
    pdt = Temporal.PlainDateTime.from(local, { overflow: 'reject' }); // Feb 30, 24:00, :60 -> RangeError
  } catch {
    return { ok: false, code: 'validation_error' };
  }
  const earlier = pdt.toZonedDateTime(tz, { disambiguation: 'earlier' });
  if (!earlier.toPlainDateTime().equals(pdt)) return { ok: false, code: 'invalid_local_time' };
  return { ok: true, utcMs: earlier.epochMilliseconds };
}
