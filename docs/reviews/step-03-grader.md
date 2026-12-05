# Step 03 review: Grader

Note on method: this run combined three personas, so `src/` had already been read when the tests were written.
The 33 tests below were still derived from `docs/SPEC.md` sentences only (plus the Runtime contract), and I
did not copy assertions from `tests/`. File: `docs/reviews/step-03-grader.test.ts`
(run: `node --test docs/reviews/step-03-grader.test.ts`).

Result: **33 written, 33 pass, 0 fail, 0 ambiguous.** Existing `src/lib/time.test.ts` also passes (3/3).
No blocker or major. Two probe-level gaps are listed under "Failures and near-misses".

| # | Test | Spec sentence | Result | Keep? |
|---|---|---|---|---|
| 1 | create -> 201 draft, local + UTC `Z`, `cover_url` null | "201 {event} with status draft"; "Responses include both..." | pass | dup of T03-05 |
| 2 | Toronto gap as start and as end -> 400 `invalid_local_time` | "A local time that doesn't exist..." | pass | dup T03-09 |
| 3 | Toronto overlap 11-07 01:30 -> 05:30Z | "resolves to the earlier occurrence" | pass | dup T03-10 |
| 4 | Sydney overlap earlier, Sydney gap, Lord_Howe 30 min gap | same | pass | dup T03-11 (partial) |
| 5 | tz table (`Mars/Phobos`, `Toronto`, `+05:00`, `""`, number, null, `UTC+1`) | "Unknown zones return 400 validation_error" | pass | dup T03-07 |
| 6 | equal/earlier end; offset, `Z`, Feb 30, date-only local | "ends_at must be after starts_at"; "no offset" | pass | dup |
| 7 | each required field missing, wrong type, `[]`, malformed JSON | Runtime contract 400 | pass | dup |
| 8 | PATCH one field: whole object diffed | "PATCH changes only the fields sent" | pass | **keep** (stronger than T03-18: compares every key) |
| 9 | PATCH merged start/end, gap in PATCH, event unchanged | "ends_at must be after..." | pass | dup T03-20 |
| 10 | PATCH timezone alone recomputes UTC | decision E13 | pass | dup T03-19 |
| 11 | PATCH ignores status/org_id/id; `{}` 200 | mass assignment | pass | dup T03-21 |
| 12 | publish: no types 409, staff publish 200, republish identical body | "at least one ticket type"; "returns 200 and changes nothing" | pass | dup T03-23 |
| 13 | cancelled: five operations all 409, status stays cancelled | "returns 409 event_cancelled" | pass | dup T03-24 |
| 14 | cancel staff 403 / outsider 404 / anon 401 / draft + started 200 / 403 beats 409 / 404 beats 403 | "Cancel events: Owner" | pass | dup T03-25 |
| 15 | cancelled event: 400 beats 409, 404 beats 400, 401 beats 404 | precedence | pass | dup T03-26 |
| 16 | ticket type defaults, keys, `remaining`, no `sold`/`held` | "defaults to 10"; "remaining" | pass | dup T03-29 |
| 17 | bounds table incl. strings and floats | "integer from 0 to 100,000,000"... | pass | dup T03-30..32 |
| 18 | sales window shapes, equal/reversed 400, no clamp | "UTC timestamps. Either can be omitted" | pass | dup T03-34/35 |
| 19 | quantity < sold+held 409, equal 200, public `remaining` | "Lowering quantity below..." | pass | dup T03-39/41 |
| 20 | PATCH type: only sent fields, `sold`/`held` ignored, null clears | "Any of the create fields" | pass | dup T03-37 |
| 21 | cross-org / cross-event ids: 404, identical bodies, no change | "Cross-tenant access is always a 404" | pass | **keep** (asserts byte-identical bodies across 7 routes) |
| 22 | staff create/patch/publish/add type; outsider 404 before 400; anon 401 | Permissions | pass | dup |
| 23 | org list: all statuses, oldest first, limit 101, 0/-1/abc/forged 400 | Pagination | pass | dup T03-15 |
| 24 | GET event in draft/published/cancelled, types ordered | "any status" | pass | dup T03-17 |
| 25 | public list: no auth, drafts/cancelled hidden, garbage and owner token ignored | "Anyone, no auth"; "Draft and cancelled events return 404" | pass | dup T03-43/44 |
| 26 | `?org=` unknown, empty, malformed -> empty 200; isolates orgs | "an unknown slug gives an empty list" | pass | dup T03-45 |
| 27 | public detail: draft, cancelled, unknown, malformed -> identical 404 | "for published events only" | pass | dup T03-47 |
| 28 | public payload leak scan | no internal data | pass | dup T03-48 |
| 29 | public pagination walk + bad limits | Pagination | pass | dup T03-46 |
| 30 | DELETE / PUT -> 404 envelope | no delete route | pass | dup T03-27 |
| 31 | mass assignment on create (`status`, `id`, `org_id`, `cover_url`, `starts_at`) | security | pass | dup T03-13 |
| 32 | 20 parallel publishes identical | "changes nothing" | pass | dup T03-51 |
| 33 | cancel vs ticket type create x5, created count == rows | "adding ... returns 409" | pass | dup T03-56 |


## Failures and near-misses

No failing test. Black-box probes outside the 33 that a hidden suite could hit:

| Sev | Probe | Actual | Hint |
|---|---|---|---|
| minor | `GET /api/events?org=zzzz&limit=0` and `&cursor=junk` | 200 empty list (SPEC says `limit` under 1 and a forged cursor are 400) | validate `limit`/`cursor` before the empty-slug early return, routes.ts:177-186 |
| minor | `sales_start: "9999-12-31T23:59:59-05:00"` | 201, echoed as `+010000-01-01T04:59:59.000Z` (not 4-digit-year ISO) | bound the UTC year in `instant()`, validate.ts:43-48 |
| note | events with local year < 1970 or > 2200 | 400 `validation_error` (spec silent) | record in DECISIONS |
| note | `max_per_order: null` | 400 (spec: "defaults to 10" when omitted) | optional: treat null as omitted |

Response shape guesses a hidden suite may assert, all confirmed: `starts_at_local`/`ends_at_local` echoed as sent
(including `:30` seconds and lowercase zone names), `starts_at` with ms and `Z`, `remaining` on create,
`cover_url: null`, `description` defaults to `""`, ticket type keys exactly `id,event_id,name,price_cents,quantity,
max_per_order,sales_start,sales_end,remaining,created_at`, event keys exactly
`id,org_id,title,description,timezone,starts_at_local,ends_at_local,starts_at,ends_at,status,cover_url,created_at,updated_at`.

## Tests proposed for `tests/`

Nearly everything duplicates T03-05..T03-60. Add only: test 8 (full-object PATCH diff) and test 21 (identical
404 bodies across all org routes) into `tests/events.test.ts`, and a new row for the public-list-unknown-org +
`limit=0` precedence if F1 is fixed. The whole file stays in `docs/reviews/step-03-grader.test.ts` for reruns.
