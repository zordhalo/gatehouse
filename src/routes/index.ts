import type { FastifyInstance } from 'fastify';
import type { AppCtx } from '../app.ts';
import { authRoutes } from '../auth/routes.ts';
import { eventRoutes } from '../events/routes.ts';
import { holds } from '../orders/core.ts';
import { orderRoutes } from '../orders/routes.ts';
import { orgRoutes } from '../orgs/routes.ts';
import { refundRoutes } from '../refunds/routes.ts';
import { attendeeRoutes } from '../attendees/routes.ts';
import { coverRoutes } from '../covers/routes.ts';
import { webhookRoutes } from '../webhooks/routes.ts';
import { promoRoutes } from '../promo/routes.ts';
import { seatRoutes } from '../seats/routes.ts';
import { ticketRoutes } from '../tickets/routes.ts';
import { wellKnownRoutes } from './wellknown.ts';
import { waitlistRoutes } from '../waitlist/routes.ts';
import { teamRoutes } from '../teams/routes.ts';
import { healthRoutes } from './health.ts';

export async function registerRoutes(app: FastifyInstance, ctx: AppCtx) {
  healthRoutes(app, ctx);
  await authRoutes(app, ctx);
  orgRoutes(app, ctx);
  teamRoutes(app, ctx);
  eventRoutes(app, ctx);
  orderRoutes(app, ctx);
  refundRoutes(app, ctx);
  waitlistRoutes(app, ctx);
  attendeeRoutes(app, ctx);
  coverRoutes(app, ctx);
  webhookRoutes(app, ctx);
  promoRoutes(app, ctx);
  seatRoutes(app, ctx);
  ticketRoutes(app, ctx);
  wellKnownRoutes(app);
  holds.seconds = ctx.cfg.orderHoldSeconds;
}
