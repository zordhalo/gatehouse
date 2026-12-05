# Step 02 review: Grader

Method: tests written from `docs/SPEC.md` ("Runtime contract", "API: auth, orgs and members", permissions table) and `tests/helpers.ts` only, before reading `src/`, `migrations/` or `tests/*.test.ts`. Run with `node --test docs/reviews/step-02-grader.test.ts` against `localhost:8080` (via the gate wrapper). The file is `docs/reviews/step-02-grader.test.ts`.

Summary: 32 tests written, 32 passed, 0 failed, 0 ambiguous. 0 blocker, 0 major, 0 minor. One first-run failure was environmental: the builder rebuilt the app container mid-run (503 then socket reset); the rerun was green.

## 1. Tests

| # | Test | Spec sentence | Result | Request | Expected | Actual | Keep? |
|---|---|---|---|---|---|---|---|
| 1 | register -> 201 `{user, token}`, no secrets | "`201 {user, token}`", "user objects never include password hashes or tokens" | pass | register | 201, no hash keys | as expected | no (T02-01/02) |
| 2 | register duplicate, any case | "Email comparison is case-insensitive" | pass | `A@X` after `a@x` | 409 `email_taken` | as expected | no (T02-08) |
| 3 | password 9 / 10 / 1024 / 1025 | "10 to 1,024 characters" | pass | boundary table | 400,201,201,400 | as expected | no (T02-03) |
| 4 | register wrong types, missing, malformed, `[]` | "Any 400 ... is `validation_error`" | pass | 6 bodies + 2 raw | 400 | as expected | no (T02-04) |
| 5 | duplicate email + invalid password | precedence 400 before 409 | pass | register | 400 | 400 | no (T02-08) |
| 6 | login ok, email case-insensitive | "email ... case-insensitive" | pass | upper-case email | 200 | 200 | no |
| 7 | wrong password vs unknown email identical | "same message whether the email exists or not" | pass | two logins | identical text | identical | no (T02-13) |
| 8 | login malformed body | "Any 400" | pass | `{}` and number email | 400 | 400 | no |
| 9 | `/me` no token, junk, Basic, bare token | "Missing, invalid ... token" | pass | 4 requests | 401 | 401 | no (T02-24) |
| 10 | `/me` -> 200 `{user}` | table | pass | | `{user}` only | as expected | no |
| 11 | logout 204; token then 401; other token alive; second logout 401 | "After logout, that token is rejected with 401" | pass | | as listed | as expected | no (T02-25) |
| 12 | throttle: 10 x 401 then 429, even with right password, case-insensitive key | "More than 10 failed logins ... even with the right password" | pass | 10 wrong, 1 right, 1 right upper-case | 429, 429 | as expected; other email unaffected | no (T02-17/18/19) |
| 13 | throttle for unknown email | "login is not [allowed to reveal]" | pass | 11 logins | 10 x 401, 429 | as expected | no (T02-20) |
| 14 | 9 failures then success | boundary | pass | | 200 | 200 | no (T02-22) |
| 15 | 30 parallel wrong logins | exactness under concurrency | pass | | 10 x 401, 20 x 429 | exact | no (T02-30) |
| 16 | org create: shape, owner, listed with role | "the creator becomes owner" | pass | | 201 `{org}`, role owner | as expected | no (T02-33) |
| 17 | org create unauthenticated + invalid body | precedence 401 first | pass | `{}` no token | 401 | 401 | no (T02-37) |
| 18 | slug rules (2, 41 chars, upper, `_`, space, `--`, non-ASCII; 3 and 40 ok; empty name) | "lowercase letters, digits and hyphens, 3 to 40" | pass | | 400 / 201 | as expected | no (T02-34/36) |
| 19 | duplicate slug from another user | "A duplicate returns 409 `slug_taken`" | pass | | 409 | 409 | no (T02-35) |
| 20 | GET org: member 200, outsider 404, unknown 404 identical, anonymous 401 | "A non-member gets 404" | pass | | as listed | as expected, byte-identical 404 | no (T02-41) |
| 21 | `/orgs` list shows only own orgs and roles | "orgs the caller belongs to, each with the caller's role" | pass | | | as expected | no (T02-38) |
| 22 | members list shape; staff sees; outsider 404 | "paginated list of {user, role}" | pass | | | as expected | no (T02-42) |
| 23 | add member: staff 403, outsider 404, unknown email 404, dup 409 any role, upper-case email ok | "Adding someone who is already a member returns 409 `already_member`, whatever the role" | pass | | | as expected | no (T02-44..47) |
| 24 | precedence on add member (401, 404, 403, 400, 400) | precedence rule | pass | 5 requests | | as expected | no (T02-48) |
| 25 | PATCH role change; non-member target 404 even with bad body; owner bad body 400; staff 403 | "`PATCH` or `DELETE` for a user who isn't a member returns 404" | pass | | | as expected | no (T02-49/50) |
| 26 | `last_owner` on PATCH/DELETE; same-role PATCH is not a demotion; second owner demotable; removed owner loses access | "Removing or demoting the last owner returns 409 `last_owner`" | pass | | | as expected | no (T02-51..53) |
| 27 | delete: non-member 404; removed staff loses access | table | pass | | | as expected | no (T02-52) |
| 28 | `last_owner` race, 10 rounds, strict `200 x1` + (`409` or `403`) + exactly one owner left | "also when two owners demote each other at the same moment" | pass | | | 10/10, at least 5 overlapped | yes (stricter than T02-55 on the owner-count read through the API) |
| 29 | concurrent register, one email, case variants | race | pass | 20 | 1 x 201, 19 x 409 | exact | no (T02-29) |
| 30 | concurrent org create, one slug, 4 users | race | pass | 16 | 1 x 201, 15 x 409 | exact | no (T02-58) |
| 31 | pagination on `/orgs`: `limit` 0,-1,abc,1.5,empty, forged cursor -> 400; 1000 -> 200; walk of 3 | "A `limit` under 1, or a cursor the server didn't issue, returns 400" | pass | | | as expected | no (T02-39/40) |
| 32 | unknown route and wrong method envelope | "Every non-2xx response has this body" | pass | `GET /nope`, `PUT /auth/login` | 404 envelope | 404 envelope | no (T01-04) |

## 2. Failures by severity

None. Every spec sentence in scope has a passing black-box test; the existing `tests/` suite already covers all of these (the "Keep?" column is `no` for 31 of 32 because a `T02-nn` equivalent exists).

Risk the tests cannot settle (not failures):
- Throttle boundary (note): tests 12, 13, 14, 15 pin D47 (the 11th attempt is the first 429). If the hidden suite reads "more than 10" as 11 admitted failures, tests 12 and 15 would flip. Proposed DECISIONS wording is already D47; keep.
- Two-owner swap (note): test 28 tolerates `403` for a late arrival, as T02-55 does. A hidden test asserting `409` only would flake at about 1 in 40 under load (chaos report).

## 3. Proposed tests to add

Final contents are in `docs/reviews/step-02-grader.test.ts`. Nothing in it is missing from `tests/` except these two gaps found while reading the spec for hidden-suite cases; both would need a decision first:

| File | Test id | Purpose |
|---|---|---|
| `tests/auth.test.ts` | T02-60 | a lone-surrogate `name` is either rejected (400) or round-trips byte-exact; today it is silently replaced by U+FFFD (adversary #1) |
| `tests/conc/members.test.ts` | T02-59 (was cut) | three owners demote in a cycle: never zero owners, no 5xx (passes 20/20 today) |
