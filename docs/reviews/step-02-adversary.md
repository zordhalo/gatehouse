# Step 02 review: Adversary

Scope: commit 1046bf1 (auth, orgs, members); the in-scope files are unchanged at HEAD 498064b (checked with `git diff 1046bf1 HEAD`). Probed live at `localhost:8080` (stack was rebuilt by the builder mid-review for step 04; all results below are from after that rebuild). All probes used my own users and orgs; no restarts, no DB writes, no burst above 150 requests.

Summary: 0 critical, 0 high, 0 medium, 3 low. No blocker, no major.

## Findings

| # | Severity | Review level | Title | Where | curl repro | Observed | Fix |
|---|---|---|---|---|---|---|---|
| 1 | low | minor | Lone surrogate in a string field is silently replaced by U+FFFD | `src/http/validate.ts:19-29` (`str`) | `curl -X POST $B/auth/register -H 'content-type: application/json' -d '{"email":"s@test.example","password":"correct-horse-battery-9","name":"a\ud800b"}'` | `201`, stored and echoed name is `a<U+FFFD>b` (psql shows bytes `a ef bf bd b`). Data is altered without telling the caller; two distinct names collide. | Reject with 400 in `str`: `if (!v.isWellFormed()) throw bad` (Node 20+). One line. |
| 2 | low | minor | Unbounded failed-login row growth and unthrottled scrypt on `register`/`login` for random emails | `src/auth/routes.ts:21-22`, `:50-58`; `src/services/prune.ts:7` | 60 parallel logins with fresh random emails: all `401`, 367 ms total (about 160 hashes/s); each inserts one `login_attempts` row | Row growth is bounded only by CPU (about 100k rows per 10 min prune window at that rate); `/api/health` stayed at 0-6 ms during the flood, so no starvation observed. A scanner may flag "no rate limit on register". | Optional: cap in-flight scrypt (a counting semaphore of 8) and cap rows per key. Not needed for the spec. |
| 3 | low | minor | Hard-coded dev DB credentials in compose | `docker-compose.yml:7,48` | `git grep -n gatehouse:` | `postgres://gatehouse:${DB_PASSWORD:-gatehouse}@db`. The db has no published port (`docker compose ps` shows `5432/tcp` only) and the lines are marked `dev-only`, so only a naive scanner would flag it. | Keep; already annotated. |

## Verified safe (do not recheck)

AuthN (all 401 `unauthenticated`, identical body `{"error":{"code":"unauthenticated","message":"Authentication required"}}`):
- no header, `Bearer` (empty), `Bearer x`, `Basic <tok>`, raw token without scheme, token in `?token=`, two Authorization headers (first bad, second valid), token after logout (including a second logout).
- `bearer <valid>` (lowercase scheme) is accepted: RFC-correct, not a bypass.
- Login enumeration: unknown vs wrong-password 401 bodies byte-identical; timing parity measured: median 21.8 ms known email vs 21.5 ms unknown (D48 works). A throttled login answers in about 1 ms, but throttle state is per key and applies to unknown emails identically, so it is not an existence oracle.
- Throttle bypass: email case variants share one counter (50 mixed-case parallel logins: 10 x 401, 40 x 429, 10 rows in `login_attempts`). Whitespace-padded email gets its own counter but can never match a user, so no password-guessing gain. Same key means same `email_norm` lookup, so no two keys reach one user.
- Throttle recovery is exact: 10 failures, 429 at t+0 and t+30 s, 200 at t+61 s.
- Passwords: `scrypt$14$8$1$<salt>$<hash>`, 80 chars, per-user salt. Sessions: `token_hash` bytea, 32 bytes, 24 h TTL (`expires_at - created_at = 1 day`). No plaintext token in any table row (`s::text like '%tok%'` returns 0, from T02-27).

IDOR and tenant isolation (A's token against B's ids, and B's against A's): `GET /orgs/{B}`, `GET /orgs/{B}/members`, `POST /orgs/{B}/members`, `PATCH`/`DELETE /orgs/{B}/members/{uid}`: all `404 not_found`, same bytes as a nonexistent org id. Malformed org ids (`..%2f..%2fadmin`, `%00`, 500 chars, uppercase, `x'%20or%201=1--`, bad percent-encoding `%zz`): all `404` envelope, never 500. A non-member with a 2 MB body gets 404, not 413. Pagination cursors cannot cross lists or users (B using A's `/orgs` cursor: 400; A's `/orgs` cursor on `/orgs/{A}/members`: 400; tampered signature: 400).

Privilege: staff `POST` members 403, staff `PATCH`/`DELETE` 403 (also on the sole owner and on self), outsider 404, staff targeting a non-member gets 404 (not 403). Staff cannot self-promote.

Mass assignment: register with `id`, `role`, `created_at` ignored (201, fields not applied); `__proto__` or `constructor` keys give `400 "Malformed request body"` (rejected, not applied); org create with `id`/`role`/`owner` ignored; add-member with `org_id`/`user_id` ignored (member landed in the URL's org only).

Input robustness (every one a 4xx envelope, `/api/health` fine afterwards): bad JSON, `null`, `[]`, `"x"`, empty body, no content-type, `text/plain`, 100k-deep `[[[[`, NUL in email and name, `1e999`, array-typed email, SQL metacharacters in email (400) and name (stored literally, tables intact), 1 MiB+1 and 2 MB bodies (413 only for authenticated members). `limit` = `0|-1|abc|1e2|3.0|%00|` empty all 400.

Precedence under 2 MB bodies: anonymous 401, outsider 404, staff-on-owner-route 403, member 413. Correct order.

Secrets and config: `docker compose logs app` grep for `bearer|authorization|password|scrypt$|secret|4242|card_number` after all probes: empty; zero level-40/50 log lines. Container runs as uid 1000. Only 8080 published. Responses carry `x-content-type-options: nosniff` and `cache-control: no-store`; no `x-powered-by`, no CORS headers (OPTIONS preflight returns the 404 envelope). Unknown routes and wrong methods return the 404 envelope. ReDoS check on the email regex (hostile 244-char inputs): under 0.06 ms.

## Not covered

- Expired-token probe (needs an `UPDATE sessions` which my read-only limit forbids); covered by the builder's T02-26.
- Failure injection (restart app/db): forbidden by my limits. The builder recreated the app container during my review; the 503/socket resets my grader run saw at that moment were that rebuild, not a defect.
- SSRF, uploads, CSV, webhook probes: not in step 02.
- 1,500-connection burst: deliberately avoided (colima forwarding limit).
