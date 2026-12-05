// Keeps login_attempts (one row per failed login, any email) and dead sessions from growing forever.
import type { BgCtx } from './background.ts';

export async function pruneLoop({ sql, log }: BgCtx, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      await sql`delete from login_attempts where at < clock_timestamp() - interval '10 minutes'`;
      await sql`delete from sessions where expires_at < clock_timestamp() - interval '1 day'`;
    } catch (e: any) {
      log.warn({ errCode: e?.code }, 'prune failed');
    }
    await new Promise((r) => { const t = setTimeout(r, 60_000); t.unref(); signal.addEventListener('abort', () => { clearTimeout(t); r(null); }, { once: true }); });
  }
}
