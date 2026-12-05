// Post-quantum signing (step 11, branch pq-upgrade). ML-DSA-65 (FIPS 204, security category 3) via node:crypto.
// Additive only: the spec's HMAC webhook signature is never touched, and every feature is off unless its flag is on.
// Key material never lives in the repo: the 32-byte seed comes from GATEHOUSE_PQ_SIGNING_SEED or is generated once
// and persisted in app_config (same pattern as the cursor key), so restarts keep the same key and kid.
import crypto, { type KeyObject } from 'node:crypto';
import type { Sql } from '../db.ts';

export const WEBHOOK_CTX = Buffer.from('gatehouse-webhook-v1'); // domain separation: a webhook signature never
export const TICKET_CTX = Buffer.from('gatehouse-ticket-v1');   // verifies as a ticket proof, and vice versa

export interface PqSigner {
  kid: string;
  alg: 'ML-DSA-65';
  publicRaw: Buffer;
  sign(context: Buffer, data: Buffer): Promise<Buffer>;
}

export const kidOf = (publicRaw: Buffer) => crypto.createHash('sha256').update(publicRaw).digest().subarray(0, 16).toString('base64url');

export function signerFromSeed(seed: Buffer): PqSigner {
  if (seed.length !== 32) throw new Error('GATEHOUSE_PQ_SIGNING_SEED must be 32 bytes (base64url)');
  const priv: KeyObject = crypto.createPrivateKey({ key: seed, format: 'raw-seed', asymmetricKeyType: 'ml-dsa-65' } as any);
  const publicRaw = crypto.createPublicKey(priv).export({ format: 'raw-public' } as any) as Buffer;
  return {
    kid: kidOf(publicRaw), alg: 'ML-DSA-65', publicRaw,
    // Callback form: signing runs on the libuv threadpool, never on the event loop. Algorithm must be null for ML-DSA.
    sign: (context, data) => new Promise((res, rej) =>
      crypto.sign(null, data, { key: priv, context } as any, (e, sig) => (e ? rej(e) : res(sig)))),
  };
}

export function pqVerify(publicRaw: Buffer, context: Buffer, data: Buffer, sig: Buffer): boolean {
  const key = crypto.createPublicKey({ key: publicRaw, format: 'raw-public', asymmetricKeyType: 'ml-dsa-65' } as any);
  return crypto.verify(null, data, { key, context } as any, sig);
}

/** The process-wide signer, or null when every PQ flag is off. Set once at boot (initPq). */
export const pq: { signer: PqSigner | null; webhookSigning: boolean; ticketProof: boolean } = { signer: null, webhookSigning: false, ticketProof: false };

export async function initPq(sql: Sql, cfg: { pqWebhookSigning: boolean; pqTicketProof: boolean; pqSigningSeed: Buffer | null }) {
  pq.webhookSigning = cfg.pqWebhookSigning;
  pq.ticketProof = cfg.pqTicketProof;
  if (!cfg.pqWebhookSigning && !cfg.pqTicketProof) return;
  let seed = cfg.pqSigningSeed;
  if (!seed) {
    await sql`insert into app_config (key, value) values ('pq_signing_seed', ${crypto.randomBytes(32)}::bytea) on conflict (key) do nothing`;
    const [row] = await sql`select value from app_config where key = 'pq_signing_seed'`;
    seed = Buffer.from(row!.value);
  }
  pq.signer = signerFromSeed(seed);
}

/** The canonical string a ticket proof signs: binds ticket, event and code without containing the code. */
export const ticketProofInput = (t: { id: string; event_id: string; code: string }) =>
  Buffer.from(`gatehouse-ticket-v1|${t.id}|${t.event_id}|${crypto.createHash('sha256').update(t.code).digest('hex')}`);

const proofCache = new Map<string, string>(); // ponytail: unbounded-ish cache capped at 50k entries, LRU if memory matters

/** Adds `proof` to buyer-facing ticket objects when PQ_TICKET_PROOF is on; returns them unchanged otherwise. */
export async function withProofs<T extends { id: string; event_id: string; code?: string }>(tickets: T[]): Promise<(T & { proof?: string })[]> {
  if (!pq.ticketProof || !pq.signer) return tickets;
  return Promise.all(tickets.map(async (t) => {
    if (!t.code) return t; // no code shown to this caller, so no proof either
    const k = `${t.id}:${t.code}`;
    let proof = proofCache.get(k);
    if (!proof) {
      proof = (await pq.signer!.sign(TICKET_CTX, ticketProofInput(t as any))).toString('base64url');
      if (proofCache.size > 50_000) proofCache.clear();
      proofCache.set(k, proof);
    }
    return { ...t, proof };
  }));
}
