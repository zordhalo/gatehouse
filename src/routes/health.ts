import type { FastifyInstance } from 'fastify';
import type { AppCtx } from '../app.ts';
import { AppError } from '../errors.ts';

export function healthRoutes(app: FastifyInstance, { sql }: AppCtx) {
  app.get('/api/health', { config: { access: 'public' } }, async () => {
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1500).unref());
    try {
      await Promise.race([sql`select 1`, timeout]);
    } catch {
      throw new AppError(503, 'unavailable', 'Database unavailable');
    }
    return { status: 'ok' };
  });
}
