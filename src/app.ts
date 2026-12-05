import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import sjson from 'secure-json-parse';
import type { Config } from './config.ts';
import type { Sql } from './db.ts';
import { AppError, errorBody } from './errors.ts';
import { installAccess, type AccessDeps } from './http/access.ts';
import { BAD_BODY } from './http/validate.ts';
import multipart from '@fastify/multipart';
import { registerRoutes } from './routes/index.ts';

export interface AppCtx { cfg: Config; sql: Sql; cursorKey: Buffer; access: AccessDeps }

// Never log bodies, SQL params, tokens or card numbers.
export const loggerOptions = (level: string) => ({
  level,
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.password_hash', '*.card_number', '*.secret', '*.token', '*.token_hash', '*.code'],
    censor: '[redacted]',
  },
});

export async function buildApp(ctx: AppCtx, o: { logger?: boolean | object } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: o.logger ?? loggerOptions(ctx.cfg.logLevel),
    disableRequestLogging: true, // FSTDEP023 warning is cosmetic; removed only in fastify@6
    bodyLimit: 1_048_576,
    routerOptions: { ignoreTrailingSlash: true, maxParamLength: 200 },
    exposeHeadRoutes: false,
    trustProxy: false,
    requestTimeout: 30_000,
    keepAliveTimeout: 65_000,
    forceCloseConnections: 'idle',
    genReqId: () => randomUUID(),
    // Router-level failures (bad percent-encoding in a path): no route can match, so 404 like any
    // malformed id, with the envelope and headers.
    frameworkErrors: (_e, _req, reply: any) => {
      reply.code(404).header('x-content-type-options', 'nosniff').header('cache-control', 'no-store')
        .send(errorBody('not_found', 'Resource not found'));
    },
    // Socket-level parse failures (oversized headers, malformed HTTP) never reach Fastify routing.
    clientErrorHandler: (e: any, socket) => {
      if (!socket.writable) return socket.destroy();
      const status = e?.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400;
      const body = JSON.stringify(errorBody('validation_error', status === 431 ? 'Request headers too large' : 'Invalid request'));
      socket.end(`HTTP/1.1 ${status} ${status === 431 ? 'Request Header Fields Too Large' : 'Bad Request'}\r\n` +
        `content-type: application/json; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\n` +
        `x-content-type-options: nosniff\r\ncache-control: no-store\r\nconnection: close\r\n\r\n${body}`);
    },
  });

  // Parsers never throw: a malformed body becomes BAD_BODY and the handler rejects it with 400 only
  // after auth and resource checks, so it can never beat a 401/404/403.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = body as string;
    if (text.trim() === '') return done(null, undefined);
    try {
      const v = sjson.parse(text, undefined, { protoAction: 'error', constructorAction: 'error' });
      done(null, v === null ? BAD_BODY : v); // a JSON literal null is not an object body
    } catch {
      done(null, BAD_BODY);
    }
  });
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, (body as Buffer).length === 0 ? undefined : BAD_BODY);
  });
  // multipart/form-data is streamed (not buffered, so bodyLimit doesn't apply); each file route reads its one
  // `file` part with its own size limit only after auth and resource checks. Over the limit -> 413.
  await app.register(multipart, { throwFileSizeLimit: true, limits: { files: 1, fields: 10, parts: 20, fieldSize: 1024 } });

  app.setNotFoundHandler((_req, reply) => {
    reply.code(404).send(errorBody('not_found', 'Resource not found'));
  });
  app.setErrorHandler((e: any, req, reply) => {
    if (e instanceof AppError) return reply.code(e.status).send(errorBody(e.code, e.message));
    if (e?.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || e?.statusCode === 413) {
      return reply.code(413).send(errorBody('payload_too_large', 'Request body too large'));
    }
    if (e?.code === '23514' && e?.constraint_name === 'tt_no_oversell') {
      return reply.code(409).send(errorBody('sold_out', 'Not enough tickets left')); // the inventory backstop fired
    }
    // Teams backstops (Addendum A): the team was deleted or the user left the org between check and write.
    if (e?.code === '23503' && ['events_team_fk', 'team_memberships_member_fk', 'team_memberships_team_fk', 'teams_parent_fk'].includes(e?.constraint_name)) {
      return reply.code(404).send(errorBody('not_found', 'Resource not found'));
    }
    if (e?.code === '23514' && e?.constraint_name === 'teams_path_depth') {
      return reply.code(400).send(errorBody('team_too_deep', 'Teams nest at most 5 levels deep'));
    }
    // A lock or statement timeout is load, not a bug: 503, retryable, nothing was written (steps 5-7 gate C1).
    if (e?.code === '55P03' || e?.code === '57014') {
      return reply.code(503).send(errorBody('unavailable', 'Busy, try again'));
    }
    if (typeof e?.code === 'string' && /^22/.test(e.code)) {
      return reply.code(400).send(errorBody('validation_error', 'Invalid request')); // PG data exception
    }
    if (e?.validation || (e?.statusCode >= 400 && e?.statusCode < 500)) {
      return reply.code(400).send(errorBody('validation_error', 'Invalid request'));
    }
    req.log.error({ errName: e?.name, errCode: e?.code, route: req.routeOptions?.url }, 'unhandled error');
    return reply.code(500).send(errorBody('internal_error', 'Internal error'));
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    return payload;
  });

  installAccess(app, ctx.access);
  await registerRoutes(app, ctx);
  return app;
}
