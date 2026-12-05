// POST /api/auth/register, /login, /logout; GET /api/me.
import type { FastifyInstance } from 'fastify';
import type { AppCtx } from '../app.ts';
import { AppError, err } from '../errors.ts';
import { bodyObject, email, name, str } from '../http/validate.ts';
import { userDto } from '../lib/dto.ts';
import { hashPassword, hashToken, makeDummyHash, newToken, verifyPassword } from './password.ts';

const MAX_FAILURES = 10;
const isUnique = (e: any, constraint: string) => e?.code === '23505' && e?.constraint_name === constraint;

export async function authRoutes(app: FastifyInstance, { sql, cfg }: AppCtx) {
  const dummyHash = await makeDummyHash(cfg.scryptLog2N);

  app.post('/api/auth/register', { config: { access: 'public' } }, async (req, reply) => {
    const b = bodyObject(req.body);
    const em = email(b);
    const password = str(b, 'password', { min: 10, max: 1024 })!;
    const nm = name(b)!;
    // Cheap precheck before paying for scrypt; the unique constraint closes the race.
    if ((await sql`select 1 from users where email_norm = ${em}`).length) throw err(409, 'email_taken', 'Email already registered');
    const hash = await hashPassword(password, cfg.scryptLog2N);
    const token = newToken();
    try {
      const user = await sql.begin(async (tx) => {
        const [u] = await tx`insert into users (email, name, password_hash) values (${b.email as string}, ${nm}, ${hash})
                             returning id, email, name, created_at`;
        await tx`insert into sessions (token_hash, user_id, expires_at)
                 values (${hashToken(token)}, ${u!.id}, clock_timestamp() + interval '24 hours')`;
        return u!;
      });
      return reply.code(201).send({ user: userDto(user as any), token });
    } catch (e) {
      if (isUnique(e, 'users_email_norm_key')) throw err(409, 'email_taken', 'Email already registered');
      throw e;
    }
  });

  app.post('/api/auth/login', { config: { access: 'public' } }, async (req) => {
    const b = bodyObject(req.body);
    const em = str(b, 'email', { max: 254 })!;
    const password = str(b, 'password', { min: 1, max: 1024 })!;
    const key = em.toLowerCase(); // no trim: a padded email just gets its own (harmless) counter
    const failures = async (q: any) =>
      (await q`select count(*)::int as n from login_attempts
               where email_norm = ${key} and at > clock_timestamp() - interval '60 seconds'`)[0].n as number;
    // 1. Cheap precheck: an already-throttled attacker doesn't cost us a hash.
    if ((await failures(sql)) >= MAX_FAILURES) throw err(429, 'rate_limited', 'Too many login attempts');
    // 2. Verify outside any transaction; unknown emails hash against the dummy for timing parity.
    const [u] = await sql`select id, email, name, password_hash, created_at from users where email_norm = ${key}`;
    const ok = (await verifyPassword(password, u ? u.password_hash : dummyHash)) && !!u;
    // 3. Serialised per email: recheck, then record the failure or issue the token. Returned, never
    //    thrown, inside begin(), because a throw would roll back the failure row.
    const out = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(727002, hashtext(${key}))`;
      if ((await failures(tx)) >= MAX_FAILURES) return { kind: 'limited' as const };
      if (!ok) {
        await tx`insert into login_attempts (email_norm) values (${key})`;
        return { kind: 'denied' as const };
      }
      const token = newToken();
      await tx`insert into sessions (token_hash, user_id, expires_at)
               values (${hashToken(token)}, ${u!.id}, clock_timestamp() + interval '24 hours')`;
      return { kind: 'ok' as const, token };
    });
    if (out.kind === 'limited') throw err(429, 'rate_limited', 'Too many login attempts');
    if (out.kind === 'denied') throw new AppError(401, 'unauthenticated', 'Invalid email or password');
    return { user: userDto(u as any), token: out.token };
  });

  app.post('/api/auth/logout', { config: { access: 'auth' } }, async (req, reply) => {
    await sql`update sessions set revoked_at = clock_timestamp() where token_hash = ${req.tokenHash!} and revoked_at is null`;
    return reply.code(204).send();
  });

  app.get('/api/me', { config: { access: 'auth' } }, async (req) => ({ user: userDto(req.user!) }));
}
