// Expires overdue pending orders (releasing their holds) and prunes old idempotency keys.
// setTimeout chain, never setInterval: a slow tick can't overlap the next one.
import { expireOrder } from '../orders/core.ts';
import type { BgCtx } from './background.ts';

const sleep = (ms: number, signal: AbortSignal) => new Promise((r) => {
  const t = setTimeout(r, ms);
  t.unref();
  signal.addEventListener('abort', () => { clearTimeout(t); r(null); }, { once: true });
});

export async function sweepLoop({ sql, log }: BgCtx, signal: AbortSignal) {
  let lastPrune = 0;
  while (!signal.aborted) {
    try {
      for (;;) {
        const due = await sql`select id from orders where status = 'pending' and expires_at <= clock_timestamp() order by expires_at limit 50`;
        for (const { id } of due) await expireOrder(sql, id, false);
        if (due.length < 50 || signal.aborted) break;
      }
      if (Date.now() - lastPrune > 600_000) {
        await sql`delete from idempotency_keys where created_at < clock_timestamp() - interval '48 hours'`;
        lastPrune = Date.now();
      }
    } catch (e: any) {
      log.warn({ errCode: e?.code }, 'sweep failed');
    }
    await sleep(500, signal);
  }
}
