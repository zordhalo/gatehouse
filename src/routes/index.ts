import type { FastifyInstance } from 'fastify';
import type { AppCtx } from '../app.ts';
import { healthRoutes } from './health.ts';

export async function registerRoutes(app: FastifyInstance, ctx: AppCtx) {
  healthRoutes(app, ctx);
}
