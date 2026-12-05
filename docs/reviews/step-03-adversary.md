# Step 03 review: Adversary

Probed the live stack (about 900 requests, peak concurrency 20) with two tenants plus a user who owns two orgs.
Summary: **0 critical, 0 high, 0 medium, 3 low (all minor), 3 note.** No 5xx, no stack trace, no secret in
`docker compose logs app` (grep for bearer/authorization/password: empty).

## Findings

| # | Sev (review) | Title | Where | Repro | Observed | Fix |
|---|---|---|---|---|---|---|
| A1 | low (minor) | Extended-year timestamps in responses | validate.ts:43-48, dto.ts:12-13 | `POST .../ticket-types {"name":"a","price_cents":1,"quantity":1,"sales_start":"9999-12-31T23:59:59-05:00"}` | 201, `sales_start` returned as `+010000-01-01T04:59:59.000Z`; `0000-01-01T00:00:00+05:00` -> `-000001-12-31T19:00:00.000Z`. A scanner or typed client sees a malformed timestamp. No crash, DB round-trips. | Reject sales instants whose UTC year is outside 1970..2200 (same range the event local times use). |
| A2 | low (minor) | Pagination params unchecked when `?org=` names no org | routes.ts:177-186 | `curl 'localhost:8080/api/events?org=zzzz&limit=0'` and `...&cursor=junk` | 200 `{items:[],next_cursor:null}`; with a real slug the same params give 400. Inconsistent validation, tiny oracle for "slug exists" (400 vs 200 under bad `limit`). | Validate `limit`/`cursor` first, then resolve the slug. |
| A3 | low (minor) | Public payload exposes `org_id` | dto.ts:4, public routes | `curl localhost:8080/api/events/<published id>` | Opaque org id on every public event. Not a leak by itself (no member data, ids unguessable), and D56 filters by slug not id, but "no org-internal data" scanners may flag it. | Optional: omit `org_id` from the public variant of `eventDto`. |
| N1 | note | Ticket types per event are unbounded and `GET` detail returns them all | routes.ts:30, 66, 198 | create 10k types, then public detail | Large public response, no pagination. Spec-compliant; low DoS value (owner-only create). | None. |
| N2 | note | `HEAD` on event routes returns bare 404; trailing slash accepted | app.ts | `curl -I .../api/events/<id>` | 404 with no body; `/api/events/` equals `/api/events`. Harmless. | None. |
| N3 | note | Zero-width-only title accepted; lone surrogate stored as U+FFFD | routes.ts:20, validate.ts:19 | `{"title":"​",...}` | 201 / echo differs from input. | None. |

## Verified safe

**AuthN.** No header, invalid token, no token on every org route: 401 `unauthenticated`. Garbage and valid owner
`Authorization` on public routes is ignored (identical items, drafts never shown even to the owner).
**IDOR / tenant isolation.** Org-B event id on org-A path (GET, PATCH, publish, cancel, POST and PATCH ticket-types,
also with a user who owns both orgs): 404 `not_found`, identical bytes, state untouched (re-read afterwards). Ticket
type through the wrong event: 404. Malformed ids (`../x`, `%00`, 300 chars, uppercase, `evt_x`, `tt_x`): 404, never 500.
Non-member with invalid body: 404 (not 400). Cursor from org list on public list and the reverse, and unfiltered public
cursor with `?org=`: 400.
**Public leaks.** Draft, cancelled and unknown event id return identical 404 bodies (byte compare) with the same latency
(0.50/0.49/0.54 ms mean over 30). Public list over 282 events held only `published`. Key sets exactly the two DTOs; scan
for email, password, member, published_at, cancelled_at, has_cover, seq, sold, held, token: none. Cancel, DB peek:
`cancelled` events vanish from list and detail immediately.
**Privilege.** Staff on cancel: 403 (404 beats 403 on unknown or foreign event, 403 beats 409 on cancelled). Staff may
create, patch, publish, add and edit types (per Permissions table). No DELETE/PUT route: 404 envelope.
**Mass assignment.** `status`, `id`, `org_id`, `cover_url`, `published_at`, `has_cover`, `sold`, `held`, `remaining`,
`event_id`, `created_at`, `starts_at` on event and ticket-type POST/PATCH: ignored (psql: `sold`/`held` still 0,
status still draft, `starts_at` still the converted local time). `__proto__` key in JSON: no effect.
**Input robustness.** Bad JSON, empty body, `null`, array, wrong content-type: 400. NUL in title: 400. 1.1 MiB body:
413 `payload_too_large`. 100k-deep `[[[`: 400. 8 KB query: 200; 20 KB query: 431 envelope. Titles 200/201, emoji x200,
description 5000/5001. Integers as strings, floats, `1e21`, `true`, arrays, objects, `null`: 400. `limit` 0, -1, abc,
1.5, `1e2`, duplicate `limit`: 400; 101 clamps. Time zones `UTC+1`, `Z`, 65 chars, trailing newline, `../etc/passwd`,
`constructor/x`, number, null: 400; ran `localToUtc` over 456 Intl zones x 504 local times each: no throw (a `RangeError`
can not become a 500). Sales window: no offset, date-only, `:60`, `24:00`, Feb 30, `+99:00`, lowercase `t`/`z`: 400.
**Injection.** `?org=` with `'`, `%`, `_%`, `%00`, `a' OR '1'='1`, 41 chars: empty 200 list; `?org=a&org=b`: 400. All SQL
is parameterised (`grep` of routes.ts shows only tagged templates, no `unsafe`).
**Concurrency.** 15 rounds each of cancel vs ticket-type create (created count == rows, none after cancel), cancel vs
publish (cancel always final), 10 mixed PATCHes (final UTC == converted local in final zone), 20 quantity PATCHes against
`sold=3` (409 below 3 only, `sold+held <= quantity`). No 5xx, no deadlock.
**Config.** Responses carry `x-content-type-options`, `cache-control: no-store`; no `x-powered-by`, no CORS headers.

## Not covered

Docker `ps`/non-root checks (step 01 scope, no compose access beyond read-only psql). Rate limiting on public routes
(none exists; spec only requires it for login). Orders, tickets and webhooks (later steps). Timing oracle was
measured at 30 samples per path only.
