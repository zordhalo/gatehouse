// Post-quantum signing (step 11, branch pq-upgrade). ML-DSA-65 (FIPS 204, security category 3) via node:crypto.
// Additive only: the spec's HMAC webhook signature is never touched, and every feature is off unless its flag is on.
// Key material never lives in the repo or the database: the 32-byte seed comes from GATEHOUSE_PQ_SIGNING_SEED only.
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
  // Gate C2: never persist the signing seed in the database (a dump would let anyone forge proofs and signatures).
  if (!cfg.pqSigningSeed) throw new Error('PQ_WEBHOOK_SIGNING / PQ_TICKET_PROOF require GATEHOUSE_PQ_SIGNING_SEED (32 bytes, base64url)');
  void sql;
  pq.signer = signerFromSeed(cfg.pqSigningSeed);
}

/** The canonical string a ticket proof signs: binds ticket, event and code without containing the code. */
export const ticketProofInput = (t: { id: string; event_id: string; code: string }) =>
  Buffer.from(`gatehouse-ticket-v1|${t.id}|${t.event_id}|${crypto.createHash('sha256').update(t.code).digest('hex')}`);

const proofCache = new Map<string, string>(); // LRU (Map keeps insertion order), capped at 2,000 entries (gate A2)
const CACHE_MAX = 2000;

/** Adds `proof` to buyer-facing ticket objects when PQ_TICKET_PROOF is on; returns them unchanged otherwise. */
export async function withProofs<T extends { id: string; event_id: string; code?: string }>(tickets: T[]): Promise<(T & { proof?: string })[]> {
  if (!pq.ticketProof || !pq.signer) return tickets;
  return Promise.all(tickets.map(async (t) => {
    if (!t.code) return t; // no code shown to this caller, so no proof either
    const k = `${t.id}:${t.code}`;
    let proof = proofCache.get(k);
    if (proof) { proofCache.delete(k); proofCache.set(k, proof); } // refresh recency
    else {
      try {
        proof = (await pq.signer!.sign(TICKET_CTX, ticketProofInput(t as any))).toString('base64url');
      } catch {
        return t; // gate C4: a PQ failure never fails the request; the ticket is returned without a proof
      }
      proofCache.set(k, proof);
      if (proofCache.size > CACHE_MAX) proofCache.delete(proofCache.keys().next().value!);
    }
    return { ...t, proof };
  }));
}
