// Step 11 (a): the public key set receivers and door scanners use to verify ML-DSA-65 signatures.
// A key-set document, not a paginated list (D-Q4). 404 in the standard envelope when every PQ flag is off.
import type { FastifyInstance } from 'fastify';
import { notFound } from '../errors.ts';
import { pq } from '../crypto/pq.ts';

export function wellKnownRoutes(app: FastifyInstance) {
  app.get('/api/.well-known/gatehouse-webhook-keys', { config: { access: 'public' } }, async (_req, reply) => {
    const s = pq.signer;
    if (!s) throw notFound();
    reply.header('cache-control', 'public, max-age=300');
    return { keys: [{ kid: s.kid, kty: 'AKP', alg: s.alg, use: 'sig', pub: s.publicRaw.toString('base64url') }] };
  });
}
