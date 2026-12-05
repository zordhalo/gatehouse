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
  };
}
