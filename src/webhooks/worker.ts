// Webhook delivery worker. The outbox is webhook_deliveries (one row per event x subscribed webhook,
// written in the business transaction). Claims are short leases (SKIP LOCKED); the HTTP call happens
// outside any transaction; each attempt is recorded once (UNIQUE delivery_id, attempt_no).
import { createHmac } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import type { BgCtx } from '../services/background.ts';
import { pq, WEBHOOK_CTX } from '../crypto/pq.ts';
import { secretOf } from '../crypto/secretbox.ts';
import { bareHost, guardedLookup, hostAllowed, isBlockedIp } from './ssrf.ts';

const MAX_ATTEMPTS = 5;
const TIMEOUT_MS = 5000;
const LEASE = '30 seconds'; // > TIMEOUT_MS: a crashed attempt is retried as the same attempt number
const MAX_IN_FLIGHT = 50;

export const sign = (secret: string, ts: string, body: string) => `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;

/** POST once. Resolves the status (null: no response, timeout, blocked address). Never follows redirects, never reads the body. */
export function post(rawUrl: string, body: string, headers: Record<string, string>, allowed: string[], tlsGroups?: string): Promise<number | null> {
  return new Promise((resolve) => {
    let u: URL;
    try { u = new URL(rawUrl); } catch { return resolve(null); }
    const host = bareHost(u);
    if (isIP(host) && !hostAllowed(host, allowed) && isBlockedIp(host)) return resolve(null); // literals skip `lookup`
    const mod = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
    if (!mod) return resolve(null);
    const req = mod.request(u, {
      method: 'POST', agent: false, lookup: guardedLookup(allowed) as any, signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(mod === https && tlsGroups ? { ecdhCurve: tlsGroups } : {}), // step 11 (c): never hybrid-only (validated at boot)
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'user-agent': 'Gatehouse-Webhooks/1', ...headers },
    }, (res) => { resolve(res.statusCode ?? null); res.destroy(); });
    req.on('error', () => resolve(null));
    req.end(body);
  });
}

export async function webhookLoop({ cfg, sql, log }: BgCtx, signal: AbortSignal) {
  // Boot recovery (single instance): attempts interrupted by a crash or restart retry now, not after the lease.
  await sql`update webhook_deliveries set next_attempt_at = clock_timestamp() where state = 'pending' and locked_until is not null`;
  const inFlight = new Set<Promise<void>>();

  async function deliver(d: any) {
    const body = JSON.stringify({ id: d.event_id, type: d.type, created_at: new Date(d.event_created_at).toISOString(), data: d.data });
    const ts = String(Math.floor(Date.now() / 1000));
    let secret: string | null = null;
    try { secret = secretOf({ id: d.webhook_id, secret: d.secret, secret_enc: d.secret_enc }); } catch (e: any) {
      log.warn({ webhookId: d.webhook_id, errCode: e?.code }, 'webhook secret unreadable; attempt fails, nothing sent');
    }
    const headers: Record<string, string> = secret === null ? {} : {
      'x-gatehouse-timestamp': ts, 'x-gatehouse-signature': sign(secret, ts, body), 'x-gatehouse-event': d.type, 'x-gatehouse-delivery': d.id,
    };
    if (secret !== null && pq.webhookSigning && pq.signer) {
      try {
        // Signed: `${webhook_id}.${ts}.${body}`. The webhook id binds the signature to one subscription, so a captured
        // delivery can't be replayed to another receiver that checks only the PQ signature (gate C1). HMAC input unchanged.
        const sig = await pq.signer.sign(WEBHOOK_CTX, Buffer.from(`${d.webhook_id}.${ts}.${body}`));
        headers['x-gatehouse-signature-pq'] = `ml-dsa-65=${sig.toString('base64url')}`;
        headers['x-gatehouse-key-id'] = pq.signer.kid;
        headers['x-gatehouse-webhook-id'] = d.webhook_id;
      } catch (e: any) {
        log.warn({ kid: pq.signer.kid, errCode: e?.code }, 'pq signing failed; sending HMAC only');
      }
    }
    let status = secret === null ? null : await post(d.url, body, headers, cfg.webhookAllowedHosts, cfg.webhookTlsGroups);
    if (status === 431 && headers['x-gatehouse-signature-pq']) { // receiver can't take the 4.4 KB header: same attempt, HMAC only (gate A1)
      const { 'x-gatehouse-signature-pq': _s, 'x-gatehouse-key-id': _k, 'x-gatehouse-webhook-id': _w, ...classic } = headers;
      status = await post(d.url, body, classic, cfg.webhookAllowedHosts, cfg.webhookTlsGroups);
    }
    const ok = status !== null && status >= 200 && status < 300;
    const n = d.attempts as number;
    const state = ok ? 'delivered' : n >= MAX_ATTEMPTS ? 'failed' : 'pending';
    const delay = cfg.webhookRetryBaseSeconds * 2 ** (n - 1);
    try {
      await sql.begin(async (tx) => {
        await tx`insert into webhook_delivery_attempts (delivery_id, webhook_id, event_id, attempt_no, status_code)
          select ${d.id}, ${d.webhook_id}, ${d.event_id}, ${n}, ${status} where exists (select 1 from webhooks where id = ${d.webhook_id})
          on conflict (delivery_id, attempt_no) do nothing`;
        await tx`update webhook_deliveries set state = ${state}, locked_until = null,
          next_attempt_at = clock_timestamp() + make_interval(secs => ${delay}::float8) where id = ${d.id}`;
      });
    } catch (e: any) {
      log.warn({ webhookId: d.webhook_id, attempt: n, errCode: e?.code }, 'webhook record failed'); // lease expiry retries it
    }
  }

  while (!signal.aborted) {
    try {
      const room = Math.min(20, MAX_IN_FLIGHT - inFlight.size);
      if (room > 0) {
        const due = await sql`with due as (
            select id from webhook_deliveries where state = 'pending' and next_attempt_at <= clock_timestamp()
            order by next_attempt_at limit ${room} for update skip locked),
          upd as (update webhook_deliveries d
              set attempts = d.attempts + case when d.locked_until is null then 1 else 0 end,
                  locked_until = clock_timestamp() + ${LEASE}::interval,
                  next_attempt_at = clock_timestamp() + ${LEASE}::interval
              from due where d.id = due.id returning d.id, d.event_id, d.webhook_id, d.attempts)
          select upd.*, w.url, w.secret, w.secret_enc, e.type, e.data, e.created_at as event_created_at
          from upd join webhooks w on w.id = upd.webhook_id join webhook_events e on e.id = upd.event_id`;
        // Parallel across webhooks, in emit order within one webhook (refunds before event.cancelled).
        const byHook = new Map<string, any[]>();
        for (const d of [...due].sort((a, b) => +new Date(a.event_created_at) - +new Date(b.event_created_at))) {
          (byHook.get(d.webhook_id) ?? byHook.set(d.webhook_id, []).get(d.webhook_id)!).push(d);
        }
        for (const list of byHook.values()) {
          const p: Promise<void> = list.reduce((chain: Promise<void>, d) => chain.then(() => deliver(d)), Promise.resolve())
            .finally(() => inFlight.delete(p));
          inFlight.add(p);
        }
      }
    } catch (e: any) {
      log.warn({ errCode: e?.code }, 'webhook claim failed');
    }
    await new Promise((r) => { const t = setTimeout(r, 250); t.unref(); signal.addEventListener('abort', () => { clearTimeout(t); r(null); }, { once: true }); });
  }
  await Promise.race([Promise.allSettled(inFlight), new Promise((r) => setTimeout(r, 6000).unref())]); // each bounded by 5 s
}
