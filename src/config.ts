import tls from 'node:tls';
// All configuration comes from the environment; defaults live in docker-compose.yml.
export interface Config {
  port: number;
  databaseUrl: string;
  dbPoolMax: number;
  logLevel: string;
  orderHoldSeconds: number;
  webhookRetryBaseSeconds: number;
  webhookAllowedHosts: string[];
  scryptLog2N: number;
  // Step 11 (post-quantum, branch only). All optional; off/unset reproduces the scored build exactly.
  pqWebhookSigning: boolean;
  pqTicketProof: boolean;
  pqSigningSeed: Buffer | null;
  webhookTlsGroups: string | undefined;
  webhookSecretEncryption: boolean;
  pqKemSeed: Buffer | null;
}

const flag = (env: Env, name: string) => {
  const v = (env[name] ?? '').trim().toLowerCase();
  if (v === '' || v === 'off' || v === 'false' || v === '0') return false;
  if (v === 'on' || v === 'true' || v === '1') return true;
  throw new Error(`Invalid ${name}`);
};

/** A base64url seed of exactly `len` bytes; any other character or length fails boot (gate C6: no lenient decoding). */
function seed(env: Env, name: string, len: number): Buffer | null {
  const v = env[name]?.trim();
  if (!v) return null;
  const b = /^[A-Za-z0-9_-]+$/.test(v) ? Buffer.from(v, 'base64url') : null;
  if (!b || b.length !== len || b.toString('base64url') !== v) throw new Error(`${name} must be ${len} bytes, base64url`);
  return b;
}

/** Outbound TLS key-exchange groups (D-Q6): validated at boot; a hybrid-only list is refused (classical receivers would fail). */
function tlsGroups(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  if (!v) return undefined; // Node 26 default already prefers X25519MLKEM768 with classical fallback
  try { tls.createSecureContext({ ecdhCurve: v }); } catch { throw new Error('Invalid WEBHOOK_TLS_GROUPS'); }
  const groups = v.split(':');
  if (!groups.some((g) => !/MLKEM/i.test(g))) throw new Error('WEBHOOK_TLS_GROUPS must include a classical fallback group (e.g. X25519MLKEM768:X25519)');
  return v;
}

type Env = Record<string, string | undefined>;

function int(env: Env, name: string, def: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return def;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`Invalid ${name}`);
  const n = Number(raw);
  if (n < min || n > max) throw new Error(`Invalid ${name}`);
  return n;
}

export function loadConfig(env: Env = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('Missing DATABASE_URL');
  const baseRaw = env.WEBHOOK_RETRY_BASE_SECONDS;
  let webhookRetryBaseSeconds = 2;
  if (baseRaw !== undefined && baseRaw.trim() !== '') {
    webhookRetryBaseSeconds = Number(baseRaw);
    if (!Number.isFinite(webhookRetryBaseSeconds) || webhookRetryBaseSeconds <= 0) throw new Error('Invalid WEBHOOK_RETRY_BASE_SECONDS');
  }
  return {
    port: int(env, 'PORT', 8080, 1, 65535),
    databaseUrl,
    dbPoolMax: int(env, 'DB_POOL_MAX', 20, 1, 200),
    logLevel: env.LOG_LEVEL || 'info',
    orderHoldSeconds: int(env, 'ORDER_HOLD_SECONDS', 600, 1, 31_536_000),
    webhookRetryBaseSeconds,
    webhookAllowedHosts: [...new Set((env.WEBHOOK_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean))],
    scryptLog2N: int(env, 'SCRYPT_LOG2_N', 14, 10, 17),
    pqWebhookSigning: flag(env, 'PQ_WEBHOOK_SIGNING'),
    pqTicketProof: flag(env, 'PQ_TICKET_PROOF'),
    pqSigningSeed: seed(env, 'GATEHOUSE_PQ_SIGNING_SEED', 32),
    webhookTlsGroups: tlsGroups(env.WEBHOOK_TLS_GROUPS),
    webhookSecretEncryption: flag(env, 'WEBHOOK_SECRET_ENCRYPTION'),
    pqKemSeed: seed(env, 'GATEHOUSE_PQ_KEM_SEED', 64),
  };
}
