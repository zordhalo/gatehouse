# Step 02: Auth, orgs and members

← [master](README.md) · [review protocol](review-protocol.md) · prev: [step 01 skeleton](step-01-skeleton.md) · next: [step 03 events](step-03-events.md)

## Goal

Identity and tenancy: register, login, logout, `/me`, organizations, members. Passwords only as scrypt hashes, tokens only as sha256 hashes, 24 h fixed expiry, the 10-failures-per-60-s login throttle keyed by email (exactly 10 failures admitted, the 11th attempt is 429, even with the right password), and `last_owner` safe under concurrent demotion. This step also makes the step 01 access registry real: `authenticate` and `membership` stop being stubs.

## Time box

Start 12:10, **target end 12:50 (40 min)**.

| Slot | Work |
|---|---|
| 12:10 to 12:20 | Instruction 1 to 4: tests first, migration, password + token + dto helpers |
| 12:20 to 12:35 | Instruction 5 to 9: access deps, register, login + throttle, logout, me, orgs |
| 12:35 to 12:45 | Instruction 10 to 12: members + org lock, pruner, wiring |
| 12:45 to 12:50 | Green run, docs, commit, launch gate, start step 03 tests |

Cut if late: T02-15 (timing statistics), T02-59 (churn), the real-time slow variant. Never cut: throttle exactness (T02-17, T02-18, T02-30), `last_owner` races (T02-55, T02-56), duplicate email and slug races, 404-before-400 on member targets.

## Spec sections

Quote from `docs/SPEC.md`, "Domain model and roles":

- "Any user can create an organization. Within an org, a user has exactly one role: **owner** or **staff**. Anyone who is not a member is a plain **attendee** from that org's point of view."
- "A member forbidden from an action in their own org gets 403 `forbidden`. A non-member gets 404 for anything inside an org."
- Permissions rows: "View org, its events (including drafts) and orders: Yes / Yes / No (404)", "Manage members and webhooks: Yes / No / No".

"API: auth, orgs and members" (the endpoint table, then **Rules**):

- "Passwords are 10 to 1,024 characters. Store them only as a slow salted hash (bcrypt, scrypt or argon2)."
- "Duplicate email on register returns 409 `email_taken`. Email comparison is case-insensitive. Registration is allowed to reveal that an email is taken; login is not."
- "Login failure returns 401 `unauthenticated` with the same message whether the email exists or not."
- "Tokens expire after 24 hours. After logout, that token is rejected with 401."
- "More than 10 failed logins for one email within 60 seconds returns 429 `rate_limited` for that email until the window passes, even with the right password."
- "Slugs are lowercase letters, digits and hyphens, 3 to 40 characters, unique. A duplicate returns 409 `slug_taken`."
- "Adding a member requires an existing user with that email, otherwise 404. Adding someone who is already a member returns 409 `already_member`, whatever the role. `PATCH` or `DELETE` for a user who isn't a member returns 404."
- "An org must always have at least one owner. Removing or demoting the last owner returns 409 `last_owner`, also when two owners demote each other at the same moment."
- "`user` objects never include password hashes or tokens."

"Runtime contract" parts that bite here: error precedence "401, 404, 403, 400, then 409", the pagination paragraph (`GET /api/orgs` and members list), "Never reveal that another tenant's resource exists".

## Research to read

| Doc | Section |
|---|---|
| `docs/research/02-security.md` | 1 (access model, 1.6 `last_owner`), 2.1 to 2.4 (passwords, tokens, login throttle; use this plan's variant of 2.4), 5 pagination, 9 attack checklist rows for auth and tenancy |
| `docs/research/01-concurrency-schema.md` | 1 identity and tenancy DDL, 3 (h) `last_owner`, "Other concurrency" (register, org create, login throttle, auth lookup) |
| `docs/research/05-stack-performance.md` | 2 rules 1 to 5 (porsager), 3 pool and threadpool (`UV_THREADPOOL_SIZE`, scrypt cost) |
| `docs/research/04-harness/spec-checklist.md` | A1 to A17, O1 to O19 |
| `docs/research/04-harness/test-plan.md` | "Per-section functional tests" for auth and orgs, "Concurrency tests" item on `last_owner` |

## Prerequisites

- Step 01 green and pushed: error envelope, `installAccess` with `AccessDeps`, `parseBearer`, `parsePage`/`toPage`/cursor key, `tx()`, `newId`, `ID_RE`, migrations runner, stack on :8080 (`docker compose up -d --build`).
- Step 01 gate reports read; blockers and majors fixed.
- `UV_THREADPOOL_SIZE=8` and `SCRYPT_LOG2_N=14` already in compose (step 01). Measure once on the box: `node -e "const c=require('crypto');console.time('s');c.scryptSync('x','y',32,{N:16384,r:8,p:1});console.timeEnd('s')"` should print 30 to 120 ms; if above 150 ms drop `SCRYPT_LOG2_N` to 13 and record it in D47.

## Files to create or change

```
migrations/002_identity.sql         users, sessions, login_attempts, orgs, memberships + indexes + CHECKs
src/auth/password.ts                hashPassword, verifyPassword, makeDummyHash (scrypt, self-describing format)
src/auth/tokens.ts                  newToken (43 chars base64url), hashToken (sha256 Buffer)
src/auth/service.ts                 createAuth(sql, cfg): register, login (throttle), logout; DUMMY hash held in closure
src/auth/deps.ts                    makeAccessDeps(sql): AccessDeps { authenticate, membership } for installAccess
src/auth/routes.ts                  POST register, login, logout; GET /api/me
src/auth/prune.ts                   startPruner(app, sql): 60 s unref'd interval deleting old login_attempts and long-expired sessions
src/lib/dto.ts                      toIso(Date), userDto, orgDto (single place that shapes public objects)
src/lib/schemas.ts                  shared JSON-schema fragments: emailSchema, nameSchema, passwordSchema, slugSchema, roleSchema
src/orgs/routes.ts                  POST/GET /api/orgs, GET /api/orgs/:orgId
src/orgs/members.ts                 GET/POST /members, PATCH/DELETE /members/:userId with the org-row lock
src/http/access.ts                  + requireOwner preValidation hook (403 unless req.org.role is owner), for routes whose 404 must outrank 403
src/routes/index.ts                 + registerAuthRoutes, registerOrgRoutes, registerMemberRoutes
src/server.ts                       + makeAccessDeps(sql) instead of the stub; startPruner
src/auth/password.test.ts           unit: format, params, round trip, tamper, dummy
src/auth/tokens.test.ts             unit: shape, uniqueness, hash stability
src/lib/schemas.test.ts             unit: slug/email/name/password via Ajv with the production options
tests/auth.test.ts                  black-box register/login/throttle/token rows (AU)
tests/orgs.test.ts                  black-box org rows (OR)
tests/members.test.ts               black-box member rows (MB)
tests/conc/auth.test.ts             races on register and login (CA)
tests/conc/members.test.ts          races on members and slugs (CM)
```

## Instructions

1. **Tests first.** Write the matrix rows as failing tests (helpers from `tests/helpers.ts`: `api`, `register`, `login`, `createOrg`, `addMember`, `expectError`, `listAll`, `psql`, `fanOut`, `histogram`, `setupTenant`, `newEmail`). Run them, watch them fail on 404s. Keep one fast loop: `node --test tests/auth.test.ts`.
2. **`migrations/002_identity.sql`.** One transaction (the runner provides it), every object `IF NOT EXISTS`-safe by virtue of the `schema_migrations` guard.
   ```sql
   CREATE TABLE users (
     id            text PRIMARY KEY DEFAULT ('usr_' || replace(gen_random_uuid()::text,'-','')),
     seq           bigint GENERATED ALWAYS AS IDENTITY,
     email         text NOT NULL CHECK (char_length(email) <= 254),
     email_norm    text GENERATED ALWAYS AS (lower(email)) STORED,
     name          text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
     password_hash text NOT NULL,
     created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
     CONSTRAINT users_email_norm_key UNIQUE (email_norm)             -- 23505 -> email_taken
   );
   CREATE TABLE sessions (
     token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),   -- sha256(token); lookup is one PK probe
     user_id    text NOT NULL REFERENCES users(id),
     created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
     expires_at timestamptz NOT NULL,                                      -- set in SQL: clock_timestamp() + interval '24 hours'
     revoked_at timestamptz
   );
   CREATE INDEX sessions_user_idx    ON sessions(user_id);
   CREATE INDEX sessions_expires_idx ON sessions(expires_at);              -- prune
   CREATE TABLE login_attempts (                                           -- FAILED attempts only (recorded after the check, see 6)
     id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     email_norm text NOT NULL,                                             -- lower(email) as typed, whether or not a user exists
     at         timestamptz NOT NULL DEFAULT clock_timestamp()
   );
   CREATE INDEX login_attempts_idx ON login_attempts(email_norm, at);
   CREATE TABLE orgs (
     id         text PRIMARY KEY DEFAULT ('org_' || replace(gen_random_uuid()::text,'-','')),
     seq        bigint GENERATED ALWAYS AS IDENTITY,
     name       text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
     slug       text NOT NULL CHECK (slug ~ '^[a-z0-9-]{3,40}$'),
     created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
     CONSTRAINT orgs_slug_key UNIQUE (slug)                               -- 23505 -> slug_taken
   );
   CREATE TABLE memberships (
     org_id     text NOT NULL REFERENCES orgs(id),
     user_id    text NOT NULL REFERENCES users(id),
     role       text NOT NULL CHECK (role IN ('owner','staff')),
     seq        bigint GENERATED ALWAYS AS IDENTITY,
     created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
     PRIMARY KEY (org_id, user_id)                                        -- 23505 -> already_member
   );
   CREATE INDEX memberships_org_seq  ON memberships(org_id, seq);          -- members list
   CREATE INDEX memberships_user_seq ON memberships(user_id, seq);         -- GET /api/orgs
   ```
   `char_length` counts code points like Ajv. Ids default in the database; `RETURNING` hands them back.
3. **`src/auth/password.ts` and `src/auth/tokens.ts`.**
   ```ts
   export async function hashPassword(pw: string, log2N?: number): Promise<string>;          // 'scrypt$14$8$1$<salt b64url>$<hash b64url>'
   export async function verifyPassword(pw: string, stored: string): Promise<boolean>;      // never throws; malformed stored -> false
   export async function makeDummyHash(log2N?: number): Promise<string>;                   // hash of 16 random bytes, same params as real hashes
   export function newToken(): string;                                                    // randomBytes(32).toString('base64url') (43 chars)
   export function hashToken(t: string): Buffer;                                          // createHash('sha256').update(t).digest()
   ```
   scrypt: `crypto.scrypt` (async, libuv threadpool, never `scryptSync`), N = `2**log2N` (default from `cfg.scryptLog2N`, 14), r 8, p 1, keylen 32, salt 16 random bytes, `maxmem: 64 * 1024 * 1024`. `verifyPassword` parses N, r, p from the stored string (so changing the default later keeps old hashes valid; reject `log2N` outside 10..17 and any `r`/`p` above 16 as malformed, which bounds the work an attacker-controlled row could force), recomputes with `Buffer.from(pw, 'utf8')`, compares with `timingSafeEqual` after a length check. No Unicode normalisation, no trimming: the password is the exact code point sequence sent.
4. **`src/lib/dto.ts` and `src/lib/schemas.ts`.**
   ```ts
   export const toIso = (d: Date): string => d.toISOString();                       // 'Z' suffix, ms precision; ONE place to change the format
   export const userDto = (u: { id: string; email: string; name: string; created_at: Date }) => ({ id: u.id, email: u.email, name: u.name, created_at: toIso(u.created_at) });
   export const orgDto  = (o: { id: string; name: string; slug: string; created_at: Date }) => ({ id: o.id, name: o.name, slug: o.slug, created_at: toIso(o.created_at) });
   ```
   Both pick fields explicitly (never `...row`), so `password_hash`, `seq`, `email_norm` cannot leak. Schema fragments (Ajv `unicode` default counts code points):
   ```ts
   export const emailSchema    = { type: 'string', maxLength: 254, pattern: "^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$" } as const;
   export const nameSchema     = { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' } as const;          // at least one non-space character
   export const passwordSchema = { type: 'string', minLength: 10, maxLength: 1024 } as const;
   export const slugSchema     = { type: 'string', pattern: '^[a-z0-9-]{3,40}$' } as const;
   export const roleSchema     = { type: 'string', enum: ['owner', 'staff'] } as const;
   ```
   Every body schema: `type: 'object'`, `required` listed, `additionalProperties: false`. ASCII-only emails are a recorded decision (D51): it makes `lower()` deterministic and removes homograph and normalisation edge cases.
5. **`src/auth/deps.ts`: real `AccessDeps`.**
   ```ts
   export function makeAccessDeps(sql: Sql): AccessDeps {
     return {
       async authenticate(tokenHash) {
         const [u] = await sql`SELECT u.id, u.email, u.name, u.created_at FROM sessions s JOIN users u ON u.id = s.user_id
                               WHERE s.token_hash = ${tokenHash} AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()`;
         return u ?? null;
       },
       async membership(orgId, userId) {
         const [m] = await sql`SELECT role FROM memberships WHERE org_id = ${orgId} AND user_id = ${userId}`;
         return m?.role ?? null;
       },
     };
   }
   ```
   `AccessDeps.authenticate` in step 01 returned `{id,email,name}`; widen the type to include `created_at: Date` here (one-line change in `src/http/access.ts`).
6. **`src/auth/service.ts`: register, login, logout.**
   - `register(email, password, name)`: `if (await sql\`SELECT 1 FROM users WHERE email_norm = ${email.toLowerCase()}\`.length) throw new AppError(409,'email_taken','Email already registered')` (cheap precheck before hashing); `const hash = await hashPassword(password)` (outside any transaction); then `sql.begin`: `INSERT INTO users (email, name, password_hash) VALUES (...) RETURNING id,email,name,created_at`, `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (${hashToken(token)}, ${u.id}, clock_timestamp() + interval '24 hours')`. Catch `err.code === '23505'` with `err.constraint_name === 'users_email_norm_key'` -> 409 `email_taken` (the race the precheck cannot close). Return `{ user: userDto(u), token }`.
   - `login(email, password)`; `key = email.toLowerCase()` (no trim: a padded email never matches a user and gets its own counter, which is harmless). Three phases, so a correct login never holds a lock during hashing and exactly 10 failures are ever admitted per key:
     ```ts
     const failures = async (q: Sql | TransactionSql) =>
       (await q`SELECT count(*)::int AS n FROM login_attempts WHERE email_norm = ${key} AND at > clock_timestamp() - interval '60 seconds'`)[0].n;
     // phase 1: cheap pre-check, no lock, saves the hash cost for an attacker already throttled
     if (await failures(sql) >= 10) throw new AppError(429, 'rate_limited', 'Too many login attempts');
     // phase 2: verify OUTSIDE any transaction. Unknown email verifies against the DUMMY hash (timing parity, A9).
     const [u] = await sql`SELECT id, email, name, password_hash, created_at FROM users WHERE email_norm = ${key}`;
     const ok = (await verifyPassword(password, u ? u.password_hash : dummyHash)) && !!u;
     // phase 3: serialised per key; recheck, then record OR issue. RESULT IS RETURNED, never thrown inside begin():
     // a throw would roll back the failure row and the throttle would never count anything.
     const out = await sql.begin(async tx => {
       await tx`SELECT pg_advisory_xact_lock(727002, hashtext(${key}))`;       // two-int form: separate key space from the migration lock 727001
       if (await failures(tx) >= 10) return { kind: 'limited' as const };       // 429 is not recorded, so spam cannot extend the lock-out
       if (!ok) { await tx`INSERT INTO login_attempts (email_norm) VALUES (${key})`; return { kind: 'denied' as const }; }
       const token = newToken();
       await tx`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (${hashToken(token)}, ${u.id}, clock_timestamp() + interval '24 hours')`;
       return { kind: 'ok' as const, user: userDto(u), token };
     });
     // after COMMIT: limited -> 429 rate_limited; denied -> 401 unauthenticated 'Invalid email or password'; ok -> 200
     ```
     Fixed 401 message `Invalid email or password` for unknown email, wrong password, malformed email: byte-identical bodies. Successful logins neither consume nor reset failure slots (D49). With 50 parallel wrong attempts the advisory lock serialises phase 3: the first 10 commit a failure row and answer 401, the other 40 see 10 and answer 429.
   - `logout(tokenHash)`: `UPDATE sessions SET revoked_at = clock_timestamp() WHERE token_hash = ${tokenHash} AND revoked_at IS NULL`. Only that token is revoked.
   - `createAuth(sql, cfg)` computes `dummyHash = await makeDummyHash(cfg.scryptLog2N)` once at boot.
7. **`src/auth/routes.ts`.** All with `config: { access }` and Ajv schemas:
   - `POST /api/auth/register` `public`; body `{email: emailSchema, password: passwordSchema, name: nameSchema}`, all required; `201 {user, token}`.
   - `POST /api/auth/login` `public`; body `{email: {type:'string', maxLength: 254}, password: {type:'string', minLength: 1, maxLength: 1024}}`, both required (a malformed email is a 401 like any unknown one, an over-long or empty password is a 400 because the hash cost must be bounded); `200 {user, token}`.
   - `POST /api/auth/logout` `auth`; no schema, `reply.code(204).send()` (no body, no content-type); `401` for any bad token happens in `onRequest` already.
   - `GET /api/me` `auth`; `200 {user: userDto(req.user)}`.
8. **`src/orgs/routes.ts`.**
   - `POST /api/orgs` `auth`; body `{name: nameSchema, slug: slugSchema}`; `sql.begin`: `INSERT INTO orgs (name, slug) VALUES (...) RETURNING id,name,slug,created_at`, `INSERT INTO memberships (org_id, user_id, role) VALUES (${o.id}, ${req.user.id}, 'owner')`; `23505` on `orgs_slug_key` -> 409 `slug_taken`; `201 {org: orgDto(o)}`. Both inserts in one transaction: no org without an owner, ever.
   - `GET /api/orgs` `auth`: `const { limit, after } = parsePage(req.query, {key, tag:'orgs', scope: req.user.id})`; `SELECT o.id,o.name,o.slug,o.created_at,m.role,m.seq FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = ${req.user.id} AND m.seq > ${after} ORDER BY m.seq LIMIT ${limit + 1}`; `toPage(rows, limit, ..., r => ({ ...orgDto(r), role: r.role }))`. Oldest membership first. The item is the flat org plus `role` (D52).
   - `GET /api/orgs/:orgId` `org:member`: `SELECT id,name,slug,created_at FROM orgs WHERE id = ${orgId}`; row missing (cannot happen after the membership check, but a concurrent delete cannot exist either) -> `notFound()`; `200 {org}`.
9. **Route-level target guard.** In `src/orgs/members.ts` define `loadTarget` as a `preValidation` hook for `PATCH` and `DELETE .../members/:userId`: `if (!ID_RE.test(userId)) throw notFound()`; `SELECT role FROM memberships WHERE org_id = ${req.org.id} AND user_id = ${userId}`; none -> `notFound()`; else `req.target = { userId, role }`. This runs after the step 01 org hooks and before Ajv, so a path-referenced missing member is 404 even with an invalid body (404 outranks 400). Because 404 also outranks 403, `PATCH` and `DELETE` declare `config.access: 'org:member'` and add `requireOwner` (new export in `src/http/access.ts`: `if (req.org?.role !== 'owner') throw forbidden()`) AFTER `loadTarget`: `preValidation: [loadTarget, requireOwner]`. Staff acting on a non-member is then 404, staff acting on a real member is 403. Put a comment on both routes explaining why they are not declared `org:owner`. Inside the mutation transaction the target is re-read under the lock, because it may have been removed meanwhile.
10. **`src/orgs/members.ts`: the four member routes.**
    - `GET /api/orgs/:orgId/members` `org:member`: `SELECT u.id,u.email,u.name,u.created_at,m.role,m.seq FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ${orgId} AND m.seq > ${after} ORDER BY m.seq LIMIT ${limit + 1}`, item `{ user: userDto(r), role: r.role }`, cursor `tag:'members', scope: orgId`.
    - `POST .../members` `org:owner`; body `{email: emailSchema, role: roleSchema}` required: `SELECT id,email,name,created_at FROM users WHERE email_norm = ${email.toLowerCase()}`; none -> `notFound()`; `INSERT INTO memberships (org_id,user_id,role) VALUES (...) ON CONFLICT (org_id,user_id) DO NOTHING RETURNING role`; no row -> 409 `already_member` (any role, including self); `201 {user, role}`. A body-referenced 404 cannot outrank a body 400 (the body is not validated yet at hook time); documented deviation in D54.
    - `PATCH .../members/:userId` `org:member` + `preValidation: [loadTarget, requireOwner]`; body `{role: roleSchema}` required. Lock first, then decide:
      ```ts
      await sql.begin(async tx => {
        await tx`SELECT id FROM orgs WHERE id = ${orgId} FOR UPDATE`;          // per-org mutex: serialises ALL membership mutations of this org
        const [m] = await tx`SELECT role FROM memberships WHERE org_id = ${orgId} AND user_id = ${userId}`;
        if (!m) throw notFound();                                              // removed while we waited
        if (m.role === 'owner' && role !== 'owner') {
          const [{ n }] = await tx`SELECT count(*)::int AS n FROM memberships WHERE org_id = ${orgId} AND role = 'owner'`;
          if (n <= 1) throw new AppError(409, 'last_owner', 'An organization must keep at least one owner');
        }
        await tx`UPDATE memberships SET role = ${role} WHERE org_id = ${orgId} AND user_id = ${userId}`;
      });
      ```
      The caller's own ownership was decided by the access hook before the lock (a snapshot at request arrival, D53). That is deliberate: re-checking after the lock would turn the losing half of "two owners demote each other" into a 403 instead of the required 409 `last_owner`. Same-role PATCH is a 200 no-op. Response `200 {user, role}` (load the user row after the transaction).
    - `DELETE .../members/:userId` `org:member` + `preValidation: [loadTarget, requireOwner]`; same lock, same re-read, `m.role === 'owner'` and count <= 1 -> 409 `last_owner`; `DELETE FROM memberships WHERE ...`; `204`. An owner removing themself while another owner exists is allowed; a removed user's next org request is a 404.
    - Lock order: the org row is taken alone and never together with the events chain (idempotency row, events, orders, ticket types by id ascending); document that in a comment above `PATCH`.
11. **`src/auth/prune.ts`.** `startPruner(app, sql)`: `setInterval(..., 60_000).unref()` running `DELETE FROM login_attempts WHERE at < clock_timestamp() - interval '10 minutes'` and `DELETE FROM sessions WHERE expires_at < clock_timestamp() - interval '1 day'`, each in try/catch logging only the error code; `app.addHook('onClose', async () => clearInterval(t))`. Without it `login_attempts` grows with every spam attempt (rows for random emails).
12. **Wire up.** `src/routes/index.ts` registers `registerAuthRoutes`, `registerOrgRoutes`, `registerMemberRoutes` (one line each); `src/server.ts` builds `makeAccessDeps(sql)`, `createAuth(sql, cfg)`, calls `startPruner`. Run `npm run typecheck && npm run test:unit && npm test && npm run test:conc`; fix; tick checklist rows; commit `feat(step2): auth, orgs, members`; push; launch the gate.

## Test matrix

Files: `tests/auth.test.ts` (AU), `tests/orgs.test.ts` (OR), `tests/members.test.ts` (MB), `tests/conc/auth.test.ts` (CA), `tests/conc/members.test.ts` (CM), `src/auth/password.test.ts` (PW), `src/auth/tokens.test.ts` (TK), `src/lib/schemas.test.ts` (SC). Black-box rows hit the live stack through `tests/helpers.ts`; "psql" means a DB peek through the helper. Unit rows PW, TK, SC are folded into the black-box rows they support (listed in the "What" column).

| ID | What | Expected status / code | Type | File |
|---|---|---|---|---|
| T02-01 | Register with valid email, password, name | 201, keys exactly `user`, `token`; `user` keys exactly `id` (`usr_` + 32 hex), `email`, `name`, `created_at` (ends `Z`); token matches `^[A-Za-z0-9_-]{43}$` [A1] | spec | AU |
| T02-02 | Scan every auth and org response text for `password`, `password_hash`, `scrypt$`, `token_hash`, `seq`, `email_norm` | none present anywhere (register, login, me, orgs, members) [A6, O18] | security | AU |
| T02-03 | Password length: 9, 10, 1,024, 1,025 chars; 10 spaces; 10 emoji; 1,024 emoji | 400, 201, 201, 400; 201; 201 (code points); 201 for 1,024 emoji, 400 for 1,025 [A2] | edge | AU |
| T02-04 | Missing, `null`, number, array, object, empty string for each of `email`, `password`, `name` (18 cases) | 400 `validation_error` each [A2, A3] | edge | AU |
| T02-05 | Email table: `a`, `a@`, `@b.co`, `a b@c.co`, `a@b`, `a@@b.co`, 255-char, `a@b.co\n`, `a@b.co\u0000`, `ü@b.co`, 254-char valid | 400 for all but the last (201) [A3] | edge | AU |
| T02-06 | Name: `""`, `"   "`, 1 char, 200 chars, 201 chars, `Zoë 李雷 😀`, `<script>x</script>` | 400, 400, 201, 201, 400, 201 echoed byte-exact, 201 echoed escaped-as-data (JSON, not rewritten) [A3] | edge | AU |
| T02-07 | Body with extra `id`, `role`, `is_admin`, `password_hash`, `created_at`, `user` | 201; none reflected; `user.id` is server-generated (not the sent one) [G18] | security | AU |
| T02-08 | Duplicate email: exact, `A@X.test` vs `a@x.test`, mixed case, same email other name | 409 `email_taken` each; users row count stays 1 (psql) [A4] | spec | AU |
| T02-09 | Register `MiXed@Test.example`, then login with `mixed@test.example` and `MIXED@TEST.EXAMPLE` | `user.email` echoed as typed; both logins 200 [A7] | edge | AU |
| T02-10 | Register and login with `{`, `{"a":}`, empty body, `text/plain`, `[]`, `null`, 1.1 MiB body | 400 `validation_error` (413 `payload_too_large` for 1.1 MiB), never 5xx [G18, G19] | edge | AU |
| T02-11 | Login with valid credentials | 200 `{user, token}`; token differs from the register token; both work on `/api/me` [A7] | spec | AU |
| T02-12 | Login with upper-case email; with `" a@x.test"` (leading space); with trailing tab | 200; 401; 401 [A7] | edge | AU |
| T02-13 | Wrong password for a real user vs unknown email vs malformed email string | all 401 `unauthenticated`, byte-identical bodies [A8] | security | AU |
| T02-14 | Login input table: missing fields, wrong types, `password: ""`, 1,025-char password, 254- and 255-char email, malformed email | 400 for missing/types/empty/over-long; 401 for malformed email and 254-char unknown email [A8] | edge | AU |
| T02-15 | Timing parity: 7 rounds each of unknown-email and wrong-password logins (distinct emails to avoid the throttle) | median ratio of the two within 0.5 to 2.0 (dummy hash is run) [A9] | security | AU |
| T02-16 | Register with password `" pässwörd😀 "` (leading/trailing spaces, unicode), login with exact, then with trimmed | exact 200, trimmed 401 (no normalisation) [A5] | edge | AU |
| T02-17 | 10 wrong logins for one email, then the 11th wrong, then a 12th | first 10 are 401, 11th and 12th 429 `rate_limited` with envelope [A10] | spec | AU |
| T02-18 | After 10 failures, login with the correct password | 429 `rate_limited`, no token issued (sessions count unchanged, psql) [A10] | security | AU |
| T02-19 | 10 failures on `a@x.test` then `A@X.TEST` attempt; another email; 11 failures with rotating `X-Forwarded-For` / `X-Real-IP` | case variant shares the counter (429); other email unaffected (200); header rotation does not reset the counter (429 on the 11th) [A11] | security | AU |
| T02-20 | 11 wrong logins for a never-registered email | 10 x 401 then 429 (no existence oracle) [A11] | security | AU |
| T02-21 | After 10 failures, psql `UPDATE login_attempts SET at = at - interval '61 seconds'`, then correct login | 200 (window slides) [A10] | edge | AU |
| T02-22 | 9 failures, then 20 correct logins, then 1 wrong, then 1 wrong; psql row count | 200 x 20, then 401 (10th failure), then 429; `login_attempts` has exactly 10 rows for the key (successes and 429s consume nothing) [A10] | spec | AU |
| T02-23 | `GET /api/me` with a fresh token | 200, body exactly `{user}`, equal to the register `user` [A15] | spec | AU |
| T02-24 | Authorization table on `/api/me`, `/api/auth/logout`, `/api/orgs`: none, `Basic x`, `Bearer`, `Bearer ` + 43 random chars, 42 and 44 chars, `Bearer` + token + trailing space, two Authorization headers, 10 KB value, `bearer <valid>` (lower-case scheme) | 401 `unauthenticated` for every invalid form; lower-case scheme with a valid token is accepted (200/204) [A14, A15, A17] | security | AU |
| T02-25 | Logout with a token; then `/api/me`, `/api/orgs` with it; logout again; other token of the same user | 204 empty body; 401; 401; 401; the other token still 200 [A13, A14] | spec | AU |
| T02-26 | psql `UPDATE sessions SET expires_at = clock_timestamp() - interval '1 second'` for one token; another set to `+ interval '1 minute'` | expired: 401 on `/api/me` and `/api/orgs`; near-expiry: 200 [A12] | edge | AU |
| T02-27 | psql inspect: `password_hash` of two users with the same password; `sessions.token_hash` length and plaintext search | both start `scrypt$`, differ (salt), parse with N 16384; `octet_length(token_hash)=32`; the plaintext token appears in no column [A5, A16] | security | AU |
| T02-28 | 200 tokens from register and login (unit: `tokens.test.ts`) | all unique, all match `^[A-Za-z0-9_-]{43}$`; `hashToken` is deterministic and 32 bytes [A16] | security | AU |
| T02-29 | 50 parallel registers of one email in mixed case | histogram exactly `{201:1, 409:49}` with 49 `email_taken`; psql users count 1 [A4] | concurrency | CA |
| T02-30 | 50 parallel wrong-password logins for one email | exactly 10 x 401 and 40 x 429; psql `login_attempts` count 10; no 5xx [A10] | concurrency | CA |
| T02-31 | 9 failures, then in parallel 30 correct and 5 wrong logins | no 5xx; psql `login_attempts` count <= 10; every non-200 correct login is 429 [A10] | concurrency | CA |
| T02-32 | 30 parallel registers (distinct users) with `GET /api/health` polled during the burst | all 201 in < 15 s; every health poll 200 in < 2 s (threadpool not starved) [N] | concurrency | CA |
| T02-33 | `POST /api/orgs` `{name, slug}` then `GET /api/orgs` | 201 `{org}` with keys `id` (`org_` + 32 hex), `name`, `slug`, `created_at`; creator listed with `role: owner` [O1] | spec | OR |
| T02-34 | Slug table: `ab`, `abc`, 40 chars, 41 chars, `ABC`, `a_b`, `a b`, `a.b`, `ünï`, `-ab`, `---`, `abc\n`, `abc\u0000` | 400, 201, 201, 400, 400, 400, 400, 400, 400, 201, 201, 400, 400 [O2] | edge | OR |
| T02-35 | Duplicate slug by the same user and by another user | 409 `slug_taken` both; no org row created by the failed call (psql count) [O2] | spec | OR |
| T02-36 | Org `name` table: missing, `""`, `"  "`, number, 200 chars, 201 chars, unicode | 400, 400, 400, 400, 201, 400, 201 [O3] | edge | OR |
| T02-37 | Route sweep without a token, valid-looking ids: `GET /me`, `POST /auth/logout`, `POST/GET /orgs`, `GET /orgs/{id}`, `GET/POST /orgs/{id}/members`, `PATCH/DELETE /orgs/{id}/members/{uid}` (each also with an invalid body and with a malformed id) | 401 `unauthenticated` everywhere (401 beats 404 and 400) [A15, G14] | security | OR |
| T02-38 | User A in org1 (owner) and org2 (staff), user B in org3: `GET /api/orgs` as A and as B | A sees exactly org1 and org2 with roles `owner` and `staff`; B sees only org3; no foreign org in either [O4] | security | OR |
| T02-39 | 5 orgs for one user: walk with `limit=2`, `limit=1`, `limit=100`, `limit=101`, default; same for a 5-member org's members list | walks yield 5 distinct items oldest first, last `next_cursor` null; 101 behaves as 100 (200, <= 100 items); default <= 50 [O4, O6] | spec | OR |
| T02-40 | `limit` = `0`, `-1`, `abc`, `1.5`, empty; `cursor` = `x`, `!!!`, empty, the org-list cursor on the members list, user A's org cursor used by user B, org1's members cursor on org2's members | 400 `validation_error` for all (scoped, signed cursors) [O4, O6] | security | OR |
| T02-41 | `GET /api/orgs/{id}` as member, non-member, for an unknown id, malformed ids (`../`, `%00`, 500 chars, uppercase, SQL fragment) | 200 `{org}`; 404; 404; 404; non-member, unknown and malformed bodies byte-identical [O5, G13] | security | OR |
| T02-42 | `GET /members` as owner and as staff | 200 paginated `{user, role}` items, creator first, `user` keys exactly `id,email,name,created_at`; no secrets [O6, O18] | spec | MB |
| T02-43 | Non-member, attendee-only user and unknown org on all four member routes | 404 `not_found` each, identical bodies, no side effect (psql membership count) [O5, O8] | security | MB |
| T02-44 | Owner adds an existing user as `staff`, another as `owner`; new member opens the org and lists members | 201 `{user, role}` each; new member gets 200 on org and members, 403 on `POST members` if staff [O7] | spec | MB |
| T02-45 | Staff adds a member; non-member adds a member; user with no relation adds themself | 403 `forbidden`; 404; 404; no membership created [O8] | security | MB |
| T02-46 | Add with unknown email, same email in other case, malformed email, `role` = missing, `admin`, `OWNER`, `1`, `null` | 404 `not_found`; 201; 400; 400 for each role case [O9, O11] | edge | MB |
| T02-47 | Add an existing `staff` as `staff`, as `owner`; add an owner as `staff`; owner adds themself | 409 `already_member` each; role unchanged afterwards [O10] | spec | MB |
| T02-48 | Precedence on `POST members`: no token + bad body; non-member + bad body; staff + bad body; owner + bad body; owner + unknown email; owner + valid body for existing member | 401; 404; 403; 400; 404; 409 [G14] | spec | MB |
| T02-49 | `PATCH` staff to owner; owner to staff while another owner exists; same role again | 200 `{user, role}` each; psql roles match [O12] | spec | MB |
| T02-50 | `PATCH` errors: unknown user id; malformed id; member of another org (id valid, wrong org in path); user not in org + invalid body; invalid role; staff caller on a real member; staff caller on a non-member; no body | 404; 404; 404; 404 (404 beats 400); 400; 403; 404 (404 beats 403); 400 [O12, G14] | edge | MB |
| T02-51 | Sole owner `PATCH`es own role to staff; staff `PATCH`es own role to owner; two owners, A demotes B, then A demotes self | 409 `last_owner`; 403; 200 then 409 `last_owner`; roles unchanged by the refused calls and org still has 1 owner (psql) [O14] | security | MB |
| T02-52 | `DELETE` staff (204), then that user `GET /orgs/{id}`; delete a non-member; staff `DELETE`s a real member; staff `DELETE`s a non-member; owner removes self while a second owner exists | 204 then 404; 404; 403; 404; 204 and org still has an owner [O13, O17, G14] | spec | MB |
| T02-53 | Sole owner `DELETE`s self; owner `DELETE`s the other owner after the other owner was demoted to staff | 409 `last_owner`; 204 for the staff target; psql: org has exactly 1 owner at the end [O14] | spec | MB |
| T02-54 | Mass assignment: `PATCH` body `{role:'staff', user_id, org_id, email}`; `POST members` with `{email, role, org_id, user}`; `POST orgs` with `{name, slug, id, role}`; `POST register` with `{role}` | only declared fields applied; foreign fields ignored; ids server-generated; `PATCH` target unchanged apart from role [S] | security | MB |
| T02-55 | Two owners demote each other simultaneously, 20 rounds (fresh org each round, `Promise.all`) | every round exactly one 200 and one 409 `last_owner`; psql: exactly 1 owner left [O15] | concurrency | CM |
| T02-56 | Two owners `DELETE` each other simultaneously, 20 rounds | every round exactly one 204 and one 409 `last_owner`; org keeps 1 owner [O16] | concurrency | CM |
| T02-57 | 20 parallel adds of the same user to one org | exactly one 201 and 19 x 409 `already_member`; one membership row (psql) [O10] | concurrency | CM |
| T02-58 | 20 parallel `POST /api/orgs` with the same slug from 5 users | exactly one 201 and 19 x 409 `slug_taken`; psql: one org with that slug and exactly one owner membership, no orphan org [O2] | concurrency | CM |
| T02-59 | 60 mixed concurrent ops (add, demote, remove, promote) across 3 members and 2 orgs, repeated 3 times | no 5xx; invariant queries: every org has >= 1 owner, no duplicate memberships, no membership pointing at a missing user [O14, O15] | concurrency | CM |

## Documentation updates

- **README.md**: "API overview" auth and orgs table (paths, who, codes), a short "Authentication" paragraph (bearer token, 24 h expiry, logout revokes, throttle numbers) and the data model sketch for users, sessions, orgs, memberships.
- **HARNESS.md**: usage-log rows for the step 01 and step 02 gates; note which reviewer found what.
- **DECISIONS.md** (append, proposed text):
  - D47. "Passwords are hashed with Node's built-in async `crypto.scrypt` (N=2^14, r=8, p=1, 16-byte salt, 32-byte key), stored as `scrypt$log2N$r$p$salt$hash` so parameters can change later. Chosen over argon2 and bcrypt because it needs no native dependency and runs on the libuv threadpool (`UV_THREADPOOL_SIZE=8`). Verification parses the stored parameters and refuses values outside a safe range."
  - D48. "Session tokens are 256-bit random values (43 base64url characters), stored only as sha256 in `sessions.token_hash`, valid for a fixed 24 hours (no sliding refresh), revoked by `revoked_at` on logout. Lookup is a single primary-key probe joined to the user."
  - D49. "Login throttle: DB-backed, keyed by lower-cased email whether or not the user exists, sliding 60-second window, counted from failed attempts only. Each attempt does a pre-check, verifies the password outside any transaction, then re-checks and records under a per-key advisory lock, so exactly 10 failures are admitted and the 11th attempt is 429, also with the right password. Successful logins neither consume nor reset slots; rejected (429) attempts are not recorded. No IP component (clients can rotate addresses). Old rows are pruned every 60 s."
  - D50. "Registration reveals taken emails (allowed by the spec). Login returns one fixed 401 message for unknown email, wrong password and malformed email, and an unknown email is verified against a boot-time dummy hash with the same parameters so timing matches."
  - D51. "Emails are ASCII only, at most 254 characters, matched case-insensitively through a generated `lower(email)` column with a unique constraint, and echoed as typed. Rejecting non-ASCII removes normalisation and homograph edge cases; the unique index closes the registration race (`23505` becomes `email_taken`)."
  - D52. "`GET /api/orgs` items are the flat org object plus the caller's `role` (`{id, name, slug, created_at, role}`); member list items are `{user, role}` as in the spec. Lists are ordered by membership sequence, oldest first."
  - D53. "Every membership mutation takes `SELECT ... FROM orgs WHERE id=$1 FOR UPDATE` first, then re-reads the target and counts owners. The caller's owner status is decided by the access hook before the lock (a snapshot at request arrival), so the second of two owners demoting each other gets `last_owner`, as the spec requires, instead of a 403. The org lock is never held together with the event, order or ticket-type locks."
  - D54. "Add member: a user unknown by email is a 404, but the email is body data, so a malformed body or role is rejected with 400 first. Path-referenced members (`PATCH` and `DELETE` targets) are resolved in a route-level `preValidation` hook, so they are 404 even when the body is also invalid; the owner check for those routes runs after that hook (`requireOwner`), so a missing target is 404 before a staff caller gets 403."
  - D55. "Passwords are measured in code points (10 to 1,024), names in code points (1 to 200 with at least one non-space character). Login bounds the password to 1 to 1,024 code points so hash cost is bounded; an empty or over-long login password is 400, a wrong one is 401."
  - D56. "A background pruner (60 s, unref'd, stopped on server close) deletes login attempts older than 10 minutes and sessions expired for more than a day."
- **Checklist rows to tick** (only with a passing test): A1 to A17, O1 to O19 (O19 by id format test T02-01 and T02-33), G13 and G14 for the routes added here, G8 (ids opaque), P1 to P6 on `GET /orgs` and members, N2 (no secrets in responses), N8 (malformed input on auth routes).

## Review gate

Reviewers (master table): **Adversary, Spec Lawyer, Chaos Engineer, Grader.** Stack is up on :8080 from the final commit; reports go to `docs/reviews/step-02-<name>.md`.

**Adversary, step-specific checks**
- Auth: user enumeration through messages, status codes, timing and the throttle (unknown vs known email, malformed email, case and whitespace variants); `X-Forwarded-For` rotation; token handling (reuse after logout and after expiry via psql, token in logs: `docker compose logs`, in URLs, in error bodies); Authorization header parsing edge cases (duplicates, schemes, whitespace).
- Mass assignment on every body route (`role`, `id`, `org_id`, `user_id`, `password_hash`, `__proto__`); privilege escalation: staff promoting self or others, staff adding members, removing owners, acting on another org with a valid id in the path, an expelled member reusing a cached view.
- Tenancy: every org-scoped route as non-member returns an identical 404; member ids from another org in `PATCH` and `DELETE`; cursors replayed across users and orgs; ids guessed or malformed (`%00`, `../`, 500 characters).
- Secrets: password hashes or token hashes in any response, SQL error text in bodies, `docker compose logs` after a login storm.

**Spec Lawyer, step-specific checks**
- Walk every sentence of "Rules" under "API: auth, orgs and members" and the Permissions table rows for member management to code location and test; exact codes (`email_taken`, `slug_taken`, `already_member`, `last_owner`, `rate_limited`, `unauthenticated`, `forbidden`, `not_found`); `201` vs `200` vs `204`; response shapes (`{user, token}`, `{org}`, `{user, role}`, paginated lists).
- Precedence 401 > 404 > 403 > 400 > 409 on every route in this step (T02-37, T02-48, T02-50); the one documented deviation (unknown email on add member) is stated in D54 and README.
- Throttle semantics against the sentence "More than 10 failed logins ... within 60 seconds": the 11th attempt is the first 429; the window slides; D49 states the choice.
- DECISIONS D47 to D56 present and accurate; checklist A and O rows ticked only with a test reference.

**Chaos Engineer, step-specific checks**
- Races: 50 parallel registers of one email, 50 parallel wrong logins (exactly 10 recorded), two owners demoting and removing each other (20+ rounds), parallel adds, parallel same-slug org creates (no orphan org), mixed member churn then invariant SQL (every org has an owner).
- Transactions: failure row is committed (not thrown inside `begin`), no second connection used inside a transaction, the org lock never nests with other locks, advisory lock is transaction-scoped (no leak after an error), `tx` retry only on `40P01`.
- Resource: scrypt does not run inside a transaction or under a lock; 30 parallel registers do not starve the event loop or health; `docker compose restart db` during a login storm recovers without a stuck advisory lock or 5xx beyond the restart window.

**Grader, step-specific checks**
- From the spec alone (without reading `src/`), write the 15 to 30 hidden-style tests for auth, orgs and members including the nasty ones (expired token via psql, 429 with correct password, case-insensitive email, last-owner double demotion, non-member 404, staff 403, duplicate member 409, pagination limits), run them, and report failures plus a ready-to-commit test file for gaps.
- Specifically probe response shape guesses a hidden suite may assert: `GET /api/orgs` items carrying `role` at top level (D52), `201` bodies, `next_cursor` null at the end, `user` object fields.

**Spawn prompts** (template from `docs/plan/review-protocol.md`, filled in; Sonnet, `run_in_background: true`)

```
You are the Adversary reviewer for Gatehouse step 2. Read .claude/agents/adversary.md for your
method, docs/plan/step-02-auth-orgs.md for what was built, docs/SPEC.md sections "API: auth, orgs and members", "Domain model and roles" (Permissions) and "Runtime contract" (error format, precedence), and
docs/spec-checklist.md rows A1-A17, O1-O19, G11-G16. The stack is running on http://localhost:8080 (do not restart it
unless your method says so). Do not edit files under src/, migrations/ or tests/. Write your report to
docs/reviews/step-02-adversary.md using the severity table in docs/plan/review-protocol.md. Every
finding needs a repro. Return a 5-line summary: counts per severity and the top 3 findings.
```
```
You are the Spec Lawyer reviewer for Gatehouse step 2. Read .claude/agents/spec-lawyer.md for your
method, docs/plan/step-02-auth-orgs.md for what was built, docs/SPEC.md sections "API: auth, orgs and members", "Domain model and roles" and "Runtime contract" (error format, error codes, precedence, pagination), and
docs/spec-checklist.md rows A1-A17, O1-O19, G11-G16, P1-P8. The stack is running on http://localhost:8080 (do not restart it
unless your method says so). Do not edit files under src/, migrations/ or tests/. Write your report to
docs/reviews/step-02-spec-lawyer.md using the severity table in docs/plan/review-protocol.md. Every
finding needs a repro. Return a 5-line summary: counts per severity and the top 3 findings.
```
```
You are the Chaos Engineer reviewer for Gatehouse step 2. Read .claude/agents/chaos-engineer.md for your
method, docs/plan/step-02-auth-orgs.md for what was built, docs/SPEC.md sections "API: auth, orgs and members" (login throttle, last_owner) and "Non-functional requirements and scoring", and
docs/spec-checklist.md rows A4, A10, O2, O10, O14-O16. The stack is running on http://localhost:8080 (this step's method allows docker compose restart db during a login storm; leave the stack healthy when done). Do not edit files under src/, migrations/ or
tests/. Write your report to docs/reviews/step-02-chaos-engineer.md using the severity table in docs/plan/review-protocol.md. Every
finding needs a repro. Return a 5-line summary: counts per severity and the top 3 findings.
```
```
You are the Grader reviewer for Gatehouse step 2. Read .claude/agents/grader.md for your
method. Do NOT read src/ first: work from docs/SPEC.md sections "API: auth, orgs and members", "Domain model and roles" and "Runtime contract" (error format, precedence, pagination) and
docs/spec-checklist.md rows A1-A17, O1-O19 only. The stack is running on http://localhost:8080 (do not restart it
unless your method says so). Do not edit files under src/, migrations/ or tests/. Write your report to
docs/reviews/step-02-grader.md and your test file to docs/reviews/step-02-grader.test.ts (importing ../../tests/helpers.ts) using the severity table in docs/plan/review-protocol.md. Every
finding needs a repro. Return a 5-line summary: counts per severity and the top 3 findings.
```

## Exit criteria

- [ ] `npm run typecheck`, `npm run test:unit`, `npm test`, `npm run test:conc` green against a fresh `docker compose down -v && up`
- [ ] Throttle exact: 10 failures admitted, 11th attempt 429 also with the right password (T02-17, T02-18, T02-30)
- [ ] `last_owner` holds under 20 rounds of mutual demote and mutual remove (T02-55, T02-56)
- [ ] No response or log contains a password, hash, token or token hash (T02-02, T02-27, log scan)
- [ ] Precedence matrix rows green (T02-37, T02-48, T02-50)
- [ ] Checklist A and O rows ticked with test references; DECISIONS D47 to D56 and README updated
- [ ] Pushed; four gate reports in `docs/reviews/step-02-*.md`; zero open blockers/majors; minors in `docs/review-log.md`

## Risks and fallbacks

- **scrypt too slow or memory hungry on the box:** drop `SCRYPT_LOG2_N` to 13 (record in D47); never switch to `scryptSync`. If 30 parallel registers starve health (T02-32), add a 4-slot semaphore around `hashPassword` and `verifyPassword` (about 10 lines) before raising `UV_THREADPOOL_SIZE`.
- **Hidden suite expects `GET /api/orgs` items nested as `{org, role}`:** add an `org` key beside the flat fields (`{...orgDto, role, org: orgDto}`); one line in the map function, record it in D52.
- **Hidden suite registers a non-ASCII email:** relax `emailSchema` to allow non-ASCII in the local part and keep the generated `lower(email)` column (the DB image locale is `en_US.utf8`); the uniqueness backstop is unchanged.
- **Throttle test flakiness (60 s window edges):** rows use psql to rewind `login_attempts.at` instead of sleeping; keep one optional real-time test in `tests/slow/` only.
- **`preValidation` order bug (400 beating 404):** T02-50 fails; fix the hook registration order (access hooks, then `loadTarget`, then validation), never add checks to handlers.
- **Deadlock between org lock and a later step:** the org row is only locked here and by nothing else in the plan; if step 05 or later needs both, take the org lock first and document it above both call sites.
- **Time overrun:** ship register, login with throttle, `me`, logout, org create/list/get and the member routes with the lock; defer timing statistics, churn test and pruner to the gate fix-up.
