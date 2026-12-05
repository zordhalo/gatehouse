// Background loops (hold expiry sweep, webhook worker) attach here in steps 04 and 08.
import type { FastifyBaseLogger } from 'fastify';
import type { Config } from '../config.ts';
import type { Sql } from '../db.ts';

export interface BgCtx { cfg: Config; sql: Sql; log: FastifyBaseLogger }
type Loop = (ctx: BgCtx, signal: AbortSignal) => Promise<void>;
import { pruneLoop } from './prune.ts';
import { sweepLoop } from './sweeper.ts';
import { webhookLoop } from '../webhooks/worker.ts';
export const loops: Loop[] = [pruneLoop, sweepLoop, webhookLoop];

export function startBackground(ctx: BgCtx): () => Promise<void> {
  const ac = new AbortController();
  const running = loops.map((loop) =>
    loop(ctx, ac.signal).catch((e) => ctx.log.error({ errName: e?.name, errCode: e?.code }, 'background loop died')));
  return async () => {
    ac.abort();
    await Promise.allSettled(running);
  };
}
