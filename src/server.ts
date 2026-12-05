// Boot order: config -> db (retry) -> migrations -> cursor key -> app -> listen -> signal handlers.
// The port only opens once the database and schema are ready, so /api/health 200 means "ready".
import { join } from 'node:path';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { connectWithRetry, createSql } from './db.ts';
import { runMigrations } from './migrate.ts';
import { loadCursorKey } from './http/pagination.ts';
import { accessDeps } from './services/auth.ts';
import { startBackground } from './services/background.ts';
import { initPq } from './crypto/pq.ts';
import { initSecretbox } from './crypto/secretbox.ts';

const cfg = loadConfig();
const sql = createSql(cfg);
await connectWithRetry(sql);
const applied = await runMigrations(sql, join(import.meta.dirname, '..', 'migrations'));
const cursorKey = await loadCursorKey(sql);
await initPq(sql, cfg); // step 11: no-op unless a PQ flag is on
await initSecretbox(sql, cfg); // step 11 (d): fails boot if encryption is on without a KEM seed
const app = await buildApp({ cfg, sql, cursorKey, access: accessDeps(sql) });
app.log.info({ applied }, 'migrations applied');
const stopBackground = startBackground({ cfg, sql, log: app.log });
await app.listen({ host: '0.0.0.0', port: cfg.port });

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  setTimeout(() => process.exit(1), 10_000).unref();
  await stopBackground();
  await app.close();
  await sql.end({ timeout: 5 });
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (e: any) => app.log.error({ errName: e?.name, errCode: e?.code }, 'unhandledRejection'));
process.on('uncaughtException', (e: any) => app.log.error({ errName: e?.name, errCode: e?.code }, 'uncaughtException'));
