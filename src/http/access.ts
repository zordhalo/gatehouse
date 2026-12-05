// Central access control. Every route must declare config.access or the app refuses to boot.
//   onRequest      -> 401 for every non-public route (token checked before the body is even parsed)
//   onRequest (org) -> org routes: non-member 404, staff on an owner route 403 (before body parsing)
// Resource checks (event in org, order visibility) run first thing in each handler, then body
// validation (400), then state checks (409): precedence 401 > 404 > 403 > 400 > 409.
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { forbidden, notFound, unauthenticated } from '../errors.ts';
import { ID_RE } from '../lib/ids.ts';
import { isLead, OWNER_SCOPE, type Scope } from '../teams/scope.ts';

// org:lead (Addendum A) = an owner, or staff who lead at least one team: ledger and webhook routes.
export type Access = 'public' | 'optional' | 'auth' | 'org:member' | 'org:lead' | 'org:owner';
const ACCESS: readonly Access[] = ['public', 'optional', 'auth', 'org:member', 'org:lead', 'org:owner'];
export type Role = 'owner' | 'staff';
export interface User { id: string; email: string; name: string; created_at: Date | string }

export interface AccessDeps {
  authenticate(tokenHash: Buffer): Promise<User | null>;
  membership(orgId: string, userId: string): Promise<Role | null>;
  /** Team scope of a staff member (owners never call it). */
  scope(orgId: string, userId: string): Promise<Scope>;
}

declare module 'fastify' {
  interface FastifyContextConfig { access?: Access }
  interface FastifyRequest { user?: User; tokenHash?: Buffer; org?: { id: string; role: Role }; scope?: Scope }
}

const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/i;
export function parseBearer(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  return BEARER.exec(header)?.[1] ?? null;
}
export const hashToken = (token: string) => createHash('sha256').update(token).digest();

export function installAccess(app: FastifyInstance, deps: AccessDeps): void {
  app.addHook('onRoute', (route) => {
    const access = (route.config as any)?.access as Access | undefined;
    const where = `${route.method} ${route.url}`;
    if (!access || !ACCESS.includes(access)) throw new Error(`route ${where} has no valid config.access`);
    const orgRoute = route.url.includes(':orgId');
    if (orgRoute !== access.startsWith('org:')) throw new Error(`route ${where}: org access mismatch`);
  });

  app.addHook('onRequest', async (req) => {
    const access = req.routeOptions.config?.access;
    if (!access || access === 'public') return; // 404 handler or public route
    const token = parseBearer(req.headers.authorization);
    const user = token ? await deps.authenticate(hashToken(token)) : null;
    if (user) {
      req.user = user;
      req.tokenHash = hashToken(token!);
    } else if (access !== 'optional') {
      throw unauthenticated();
    }
    // Org membership is checked here too (not preValidation) so 404/403 beat body parse 400/413.
    if (!access.startsWith('org:')) return;
    const orgId = (req.params as any)?.orgId;
    if (typeof orgId !== 'string' || !ID_RE.test(orgId)) throw notFound();
    const role = await deps.membership(orgId, req.user!.id);
    if (!role) throw notFound();
    if (access === 'org:owner' && role !== 'owner') throw forbidden();
    req.org = { id: orgId, role };
    req.scope = role === 'owner' ? OWNER_SCOPE : await deps.scope(orgId, req.user!.id);
    if (access === 'org:lead' && !isLead(req.scope)) throw forbidden();
  });

}

/** For handlers: the owner-only check on an org:member route (after resource 404s). */
export function requireOwner(req: FastifyRequest): void {
  if (req.org?.role !== 'owner') throw forbidden();
}
