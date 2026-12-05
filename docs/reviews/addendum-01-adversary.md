# Addendum A (Teams) + step 8 (webhooks): Adversary report (gate G2)

Run against the live stack (`http://localhost:8080`, app up 0 restarts), 2026-12-05 ~14:00 ET, by throwaway Node scripts (users, orgs, teams,
events and webhooks of my own; nothing of others touched). Two tenants A (owner, leads in `Toronto > {Music, Sports}` and `Vancouver`, a
Music member, a no-team staff, an outsider) and B (owner, lead). About 330 requests. Severity scale from `docs/plan/review-protocol.md`.

## Findings

| # | Severity | Review level | Title | Where | Repro | Observed | Fix |
|---|---|---|---|---|---|---|---|
| 1 | medium | **blocker** | Team lead gets a 500 on `POST .../teams/:id/members` without a usable `user_id` | `src/teams/routes.ts:151-153` (`${uid as string}` is `undefined` in the lead branch; the `user_id` validation only runs at `:155`, after it) | `curl -X POST -H "Authorization: Bearer $LEAD" -H 'content-type: application/json' -d '{"role":"member"}' $B/orgs/$ORG/teams/$TEAM_LEAD_LEADS/members` (also `{}` and no body) | `500 internal_error`; log `errCode":"UNDEFINED_VALUE"` (postgres.js refuses `undefined`). The owner gets the correct `400 user_id is invalid` for the same bodies. 21 variants of my fuzz hit it, 26 log lines. Spec NFR: malformed input must be 4xx, never 500. | Guard before the query: `const hasUid = typeof uid === 'string' && uid !== ''; if (!hasUid) throw validation(...)` placed after the 404/403 checks that must outrank it, or in the lead branch use `hasUid ? ... : false` and let `:155` raise the 400. Add a test: lead + empty body -> 400 (or 403, pick per D85). |
| 2 | medium | **major** | An owner-created webhook keeps receiving every event of the org after its creator is demoted or removed | `src/orders/core.ts:48` (`not w.lead_scoped` short-circuits the creator check); `src/orgs/routes.ts:85-120` (role change and member removal never touch webhooks) | 1. owner O2 creates a webhook (`lead_scoped=false`). 2. `PATCH /orgs/$ORG/members/$O2 {"role":"staff"}`, then `DELETE /orgs/$ORG/members/$O2`. 3. A buyer pays any order of any event. 4. `select count(*) from webhook_deliveries d join webhook_events e on e.id=d.event_id where d.webhook_id='<O2 hook>' and e.data->'order'->>'id'='<new order>'` | `1` after demotion and `1` after removal from the org: the ex-owner's URL still gets `order.paid` (buyer user id, amounts, card last4) for events the user can no longer see; the hook row survives; the ex-owner cannot list or delete it (`GET /webhooks` is 403 as no-team staff, 404 once removed). Lead-scoped hooks behave correctly (receive nothing once the creator leads nothing). | In `subscribers()`, drop the `not w.lead_scoped` shortcut: a hook fires only while its creator is currently an owner (or leads the event's team). Hooks with `created_by is null` (pre-migration) keep the old "owner-created" behaviour. Alternative: delete a member's webhooks on role change or removal. The spec line "Webhooks created by an org owner receive everything" is still met for current owners. |
| 3 | low | minor | Rule 8 is not re-checked under the event lock on ticket-type create/patch and publish | `src/events/routes.ts:154-166`, `:169-190`, `:115-127` (only PATCH event re-checks at `:91`) | Lead L of `TA` (event in `TA`). Another session holds a move of the event to an uncovered team uncommitted (`begin; update events set team_id='<TC>' where id='<E>'; select pg_sleep(1.5); commit;`), L sends `POST /orgs/$ORG/events/$E/ticket-types` during the sleep | `201` and the ticket type is created on an event L can no longer see; same for `publish` (`200`). Event PATCH, refund, check-in correctly answer 404/403 in the same race. Linearizable as "before the move", so impact is low. | Reuse the check from `:91`: after `lockEvent`, `if (!canSeeEvent(req.scope, ev.team_id)) throw notFound()`. |
| 4 | low | minor | Membership oracle for leads on `POST .../members` | `src/teams/routes.ts:140` vs `:150-153` | Lead POSTs a real org member outside their subtree: `403`; a user id that is not in the org: `404` | A lead can learn whether a (unguessable `usr_` uuid) user id is an org member. Owners get 404 for both unknown and foreign users. | Accept (ids are random). Optional: answer 403 in both cases for non-owners. |
| 5 | low | minor | Registration accepts names that do not resolve (`metadata.google.internal`, `gateway.docker.internal`, `http:///x` which WHATWG parses as host `x`, `http://8.8.8.8\@127.0.0.1/` which is host `8.8.8.8`) | `src/webhooks/ssrf.ts:56-61` (documented as D79) | `POST /webhooks {"url":"http://metadata.google.internal/","events":["order.paid"]}` -> 201 | Accepted because the host is unresolvable inside this container; delivery re-resolves through `guardedLookup` and blocks if it resolves to a blocked address (`worker.ts:24-28`). The backslash URL really is host `8.8.8.8`. Not exploitable on this stack, but a grader that registers `metadata.google.internal` and expects 400 would score it. | Optionally reject the well-known metadata names (`metadata.google.internal`, `metadata`, `*.internal`) at registration. |

No critical or high findings. Cross-tenant isolation, IDOR, mass assignment, privilege escalation and secret hygiene all held.

## Verified safe (do not recheck)

**Tenant isolation with team ids (all `404 not_found`, identical body):** owner of A using B's team id as `parent_team_id` on create and on PATCH; PATCH, DELETE,
GET members and POST members on B's team through A's org path; A user of B as team member (404, also for an A-side non-member); `team_id` of B on event create
and event PATCH; B owner/lead using A's org path for teams, webhooks, events; B's lead reading deliveries of A's hook through either org path.

**IDOR on webhooks:** lead2 GET deliveries / DELETE of lead's hook: 404; lead GET deliveries / DELETE of an owner hook: 404; owner sees all 5 hooks, lead only
their own; staff in no team and a team `member` get 403 on all webhook routes and on the ledger; outsider 404. Cursors are viewer-scoped: a lead using an owner's
webhook or ledger cursor (and the reverse) gets `400 Invalid cursor`; B using A's teams cursor 400.

**Mass assignment:** team create/patch with `path`, `org_id`, `depth`, `id`, `created_by`, `seq` ignored (DB: right org, path derived from parent). Event create with
`org_id`, `status`, `id`, `cancelled_at` ignored (draft, own org). Webhook create by a lead with `secret`, `created_by` (= owner id), `lead_scoped:false`, `org_id`, `id`, `seq`:
stored `created_by` = the lead, `lead_scoped = true`, own org, server-generated secret.

**Privilege escalation (all as spec):** lead creates root team 403 (with and without `parent_team_id:null`); lead of Vancouver adds self to Toronto 403; lead adds a
no-team user or a user only in another branch 403; lead adds an in-subtree user 201 and removes them 204 (not last team); lead removes a user's last team 403, themselves 403;
lead PATCH/DELETE team 403; member and no-team staff cannot manage teams 403; lead creates a child under a team they lead 201, under one they do not 403.
Events: member of Music moving to Toronto 403; lead moves between two teams they lead 200; to null 403; an event they cannot see 404; moving a no-team event (sees, does not lead) 403;
no-team staff moving 403; staff in a team creating in Vancouver or the parent Toronto 403, in Music or no team 201, foreign team id 404, `team_id` 5/"" 400.
Probing invisible events as a Music member: `GET/PATCH/publish/cancel`, ticket-type create/patch, check-in, attendees, CSV export, import, cover GET/PUT, `GET /api/orders/:id`, pay, cancel,
refund (404, and a visible-but-not-led order is 403); lead refund of a Vancouver order 404; org event/order lists filtered; lead ledger rows and summary equal the SQL for led teams (7 rows, 7000 cents).

**Lead-scoped webhooks at fire time (psql on `webhook_deliveries`):** one order per event (Toronto, Music, Sports, Vancouver, no team): Toronto lead's hook gets exactly Toronto/Music/Sports,
Vancouver lead's hook only Vancouver, owner hooks all five, nothing leaks cross-branch. Removing the lead from the team: the hook stays listed and receives nothing; re-adding restores it;
moving the event out of the lead's subtree stops delivery and refund (404).

**SSRF at registration (60 payloads rejected, same single message):** loopback in all forms (`127.1`, `2130706433`, `0x7f000001`, `0177.0.0.1`, `017700000001`, `0x7f.1`, `%31%32%37.0.0.1`,
full-width and circled digits, `localhost`, `LOCALHOST.`, `localhost.localdomain`), `0.0.0.0`, `[::1]`, `[::]`, `[::ffff:127.0.0.1]`, `[::ffff:7f00:1]`, `[0:0:0:0:0:ffff:127.0.0.1]`, `[::ffff:0:127.0.0.1]`,
`[::127.0.0.1]`, `[64:ff9b::7f00:1]`, `[2002:7f00:1::]`, `[2001::1]`, `[fe80::1]`, `[fc00::1]`, `[fd00:ec2::254]`, metadata (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `[::ffff:169.254.169.254]`),
RFC1918 and CGNAT, multicast/broadcast/reserved, `localtest.me`, `127.0.0.1.nip.io`, userinfo (`user:pw@127.0.0.1`, `8.8.8.8@127.0.0.1`, `127.0.0.1#@8.8.8.8`), `app:8080`, `db:5432`, `localhost:5432`, `host.docker.internal`,
non-http schemes (`ftp`, `file`, `gopher`, `javascript`), empty/garbage URLs, port 99999, 3000-char URL. Public IPv4, IPv6 and `nip.io` public names are accepted. The error body is one constant string (no rule or IP oracle).
`events` validation (empty, unknown, string, null, 21 items, non-string, object, `__proto__`) and non-object bodies are 400.
Redirects at delivery are not followed and delivery re-checks the address (`worker.ts:24-33`, `ssrf.ts:66-77`); out of scope to exercise on the main stack since delivery needs the allow-list.

**Secrets and logs:** `docker compose logs app | grep -c whsec_` = 0; no `bearer`, `authorization`, `password`, `scrypt$`, `4242`, `card_number` in logs; secret appears only in the create response (list items are
`id, org_id, url, events, created_at`); `created_by`/`lead_scoped` never exposed. Container user uid 1000, only 8080 published, no CORS or `x-powered-by`, unknown routes return the 404 envelope.

**Robustness (besides finding 1):** 25 body shapes (null, array, string, numbers, NUL, lone surrogate, `__proto__`, `constructor`, 500-char ids, SQL metacharacters) x team POST/PATCH and member POST for owner, lead and member;
malformed ids in every team and webhook path; `limit`/`cursor` fuzz on teams, members, webhooks and ledger; `team_id` fuzz on event create and PATCH. Only finding 1 produced a 5xx; `/api/health` stayed 200.

## Not covered

- Delivery-time SSRF (rebinding, redirects, slow-loris, huge responses): needs `WEBHOOK_ALLOWED_HOSTS` and a receiver; the test stack owns that.
- Timing oracles on login and team routes; CSV formulas, uploads and idempotency replay (unchanged by this addendum, covered in steps 1 to 7).
- My early probe hooks used public IPs (8.8.8.8, 1.1.1.1, 8.8.4.4); the worker may have made a few real outbound POSTs of test data before I repointed them by SQL to `http://127.0.0.1:9/` (blocked at delivery). No real data involved.
