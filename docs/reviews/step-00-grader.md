# Step 0 review: Grader (helper trial)

Scope: could the hidden-suite author write step 1 to 3 tests with `tests/helpers.ts`? No stack was running; no test touched a real Gatehouse. Trial files: `docs/reviews/step-00-grader-trial/steps-1-3.test.ts` (24 tests, syntax-checked only, NOT run) and `docs/reviews/step-00-grader-trial/helper-probes.test.ts` (12 probes against a local fake server).

Note: while syntax-checking I imported `steps-1-3.test.ts` once, which made its tests fire at `:8080`. Nothing was listening (instant connection refusals), so no state changed, but the instruction was not respected to the letter.

Repro for every probe finding: `node /Users/zordhalo/.claude/gate/gated.mjs sh -c 'cd ~/zGithub/gatehouse && node --test --test-reporter=spec docs/reviews/step-00-grader-trial/helper-probes.test.ts'`. Probes assert the DESIRED behaviour, so a failing probe = finding. 11 of 12 fail.

## Findings

| # | Severity | Finding | Repro (probe test name) | Fix hint |
|---|---|---|---|---|
| 1 | major | `api()` has no timeout. A server that never replies hangs the whole `node --test` run (node:test has no default timeout), and so hangs the gate. | `api() has a request timeout` (still pending after 2 s) | `signal: AbortSignal.timeout(o.timeoutMs ?? 15_000)` in `fetch` |
| 2 | major | `api()` follows redirects. G17 (trailing slash, `/api/health/`) and any 301/302 are invisible; the test sees the final 200. | `api() does not follow redirects` (got 200) | `redirect: 'manual'` |
| 3 | major | `expectError` accepts an error object with extra keys (e.g. a leaked `stack`). Only top-level keys are checked. | `expectError should reject: extra key inside error` | `assert.deepEqual(Object.keys(r.body.error).sort(), ['code','message'])` |
| 4 | major | `expectError` throws a raw `TypeError` for `{error:null}` or `{error:"str"}` instead of an assertion with the `ctx` string, so failures look like helper bugs. | `expectError on {error:null} fails with a TypeError` | `assert.ok(r.body.error && typeof r.body.error==='object', ctx)` before reading `.code` |
| 5 | minor | `expectError` accepts an empty `message` (`""`). Spec only says "Human-readable detail", so arguably fine, but a hidden suite may assert non-empty. | `...reject: empty message string` | `assert.ok(msg.length > 0)` |
| 6 | minor | `expectError` never checks the `(status, code)` pair against the spec table (G15). `expectError(r, 409, 'validation_error')` passes if the app really returns that. A typo'd code in a test passes silently when the app has the same typo. | `...reject: code/status pair contradicts spec`, `...code not in spec table` | Export a `CODES: Record<code,status>` map and assert membership inside `expectError` |
| 7 | minor | `expectError` ignores the `Content-Type` response header (spec: JSON everywhere, G17 "never HTML"). | `...reject: non-JSON content-type header` | `assert.match(r.headers.get('content-type') ?? '', /application\/json/)` (guard for fakes with no headers) |
| 8 | minor | `api(token: '')` omits `Authorization` instead of sending `Bearer ` (falsy check). A natural empty-bearer test (A17) silently becomes a no-header test and passes for the wrong reason. Workaround is `headers: {authorization: 'Bearer '}`. | `api(token:'') silently omits Authorization` | `if (o.token !== undefined)` |
| 9 | minor | `raw: string` always gets fetch's implicit `text/plain;charset=UTF-8`; a request with NO Content-Type (G19 edge) can only be sent with a `Uint8Array`. Undocumented. | `api(raw:string) can send a request with no Content-Type` | Document, or add `contentType: null` meaning "send none" via `Uint8Array` |
| 10 | minor | `fanOut` returns `PromiseSettledResult[]` but `histogram()` takes `Res[]`. First-time callers pass fanOut output straight to histogram and get `{"undefined": n}`. Rejections (connection reset mid-restart) are silently mixed in. | `fanOut result feeds histogram() directly` | `fanOut` returns `Res[]` and rethrows on rejection (or add `fanOutRes`), keep a `settled` variant for restart tests |
| 11 | minor | Return shapes inconsistent: `createOrg` returns `{org, slug}`; `createEvent`/`createTicketType`/`publishEvent` return the bare object; `addMember` returns the raw `Res` (others assert success). | read `tests/helpers.ts` L84-L124 | Document in a header comment; or make `addMember` have an asserting twin |
| 12 | minor | No exported body builders. `createEvent` asserts 201, so every negative event/ticket-type test (E2-E8, T-bounds) re-types the whole default body. I wrote `evBody()` in the trial and would want `eventBody(o)`, `ticketTypeBody(o)` in helpers. | `steps-1-3.test.ts` top, `evBody` | export `eventBody`, `ticketTypeBody`; have `createEvent` use them |
| 13 | minor | `setupTenant()` has exactly one owner. The `last_owner` race (two owners demoting each other) needs two owners; I hand-rolled a PATCH promotion. | test "two owners demoting each other" | `setupTenant({ owners: 2 })` |
| 14 | note | Missing shortcuts I wished for: `expectPage(r)` (items array, `next_cursor` string or null), `expectIsoZ(s)` for every timestamp (E7, spec "Z suffix"), `expectNoSecrets(user)` (A6), `cancelEvent`/`patchEvent`/`updateMember`/`removeMember`, `asMember(role)`. `listAll` also does not assert oldest-first ordering or item uniqueness across pages. | `steps-1-3.test.ts` ISO_Z const, inline PATCH calls | add as needed in step 1 |
| 15 | note | A12 (24 h token expiry) is not testable black-box with these helpers; `psql` could backdate `expires_at` but that needs schema knowledge. Decide: test it via `psql` in a non-black-box file or keep it manual. | n/a | note in test-plan |
| 16 | note | `psql()` hard-codes `docker compose exec db` and user/db `gatehouse`, and ignores `BASE_URL`; it silently targets whatever stack is in cwd's compose project. Fine for CI, surprising for the test override. | read `tests/helpers.ts` L142 | accept `COMPOSE_FILE`/env override |

## Is `expectError` strict enough?

Mostly yes for the main contract: it checks status, exact top-level key set `['error']`, `code` equality, `message` is a string, and rejects non-JSON/HTML bodies and wrong code (verified by the existing `T00-10`). It is NOT strict on: extra keys inside `error` (#3), error as non-object (#4, crashes badly), empty message (#5), status/code pairing against the spec table (#6), and response Content-Type (#7). #3 and #4 are worth fixing now; the rest are cheap hardening.

## Trial tests

`steps-1-3.test.ts` covers, from spec alone: G11/G13/G14/G17/G18/G19, A2/A4/A6/A7/A8/A10/A13/A15/A17, org slug rules, role matrix and 401>404>403>400 precedence on members, `last_owner` including the simultaneous-demote race, E1-E8 (DST gap, fall-back earlier, offset suffix, end<=start, wrong types), publish rules, draft invisibility, cancel permissions and `event_cancelled`, ticket-type bounds and defaults, PATCH partial update, pagination 400s and clamp. Each was writable with the existing helpers; friction was findings #8, #10, #12, #13 and #14. Since they are unrun, none is proposed for `tests/` yet; run them against the step 1 to 3 stack and then promote the passing ones.

Counts: blocker 0, major 4, minor 9, note 3.
