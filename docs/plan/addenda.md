# Addenda: absorbing spec changes while the clock runs

← [master](README.md) · [review protocol](review-protocol.md) · procedure source: [`../addendum-playbook.md`](../addendum-playbook.md) (installed in step 0 from `../research/04-harness/addendum-playbook.md`) · skill: `.claude/skills/addendum/SKILL.md`

The spec says addenda arrive partway through the event and are **scored** (hidden tests include them). They are the one thing no plan can pre-build, so this file is a drill: a fixed procedure, a fixed 30-minute budget, a template to fill per addendum, and a map of where each kind of change lands in the code.

## Rules of engagement

1. **An addendum interrupts the current step only at a green commit.** If the tree is red or you are mid-transaction, finish to green (target under 5 minutes), commit and push, then switch. Never start addendum work on a red tree.
2. **Time box: 30 minutes from receipt to pushed commit.** Reviewers run after the push, off the critical path (except the Spec Lawyer pass on a CHANGED rule, which runs in parallel with implementation). Past 30 minutes with one rule unresolved: ship everything else, leave that checklist row open with a DECISIONS note, move on. Partial credit beats a late commit, and the speed score depends on the final commit time.
3. **The addendum wins** over any earlier DECISIONS entry (mark it `SUPERSEDED by ADD-N`), but not silently over a locked decision in `../research/00-build-plan.md`: if they conflict, note it in the addendum file and DECISIONS and take the safest reading.
4. **Do not email the organiser.** Ambiguity gets the safest reading plus a DECISIONS entry now; hidden tests only check defined behaviour.
5. **Migrations are additive and idempotent** (`NNN_addendum_N.sql`, `IF NOT EXISTS`); never edit an applied migration; prove a fresh `down -v && up` boot.
6. **Fix shared functions, not callers.** A CHANGED rule is found with `grep` on the old behaviour across code, tests, checklist and docs; one fix in the shared function (`promote()`, `releaseOrderLocked`, the DTO, the guard), then re-run the full suite.
7. **Max two agents building at once, never two `docker compose build`s.** Parallel Sonnet subagents only on disjoint files (route A vs route B).

## The 30-minute procedure

Mirrors [`../addendum-playbook.md`](../addendum-playbook.md) steps 0 to 6 with the budget made explicit.

| Min | Phase | Do | Output |
|---|---|---|---|
| 0 to 2 | Save | Paste the addendum verbatim into `docs/addenda/NN-<slug>.md` with the receipt time (ET, from `date`) on line 1. Full-spec replacement: keep the old as `docs/SPEC.prev.md`. Commit alone: `docs: addendum NN raw`. | timestamped raw commit |
| 2 to 7 | Diff and classify | Full replacement: `diff -u docs/SPEC.prev.md docs/SPEC.md > docs/addenda/NN.diff`, read only the diff. Partial: read twice and underline every sentence with "must", "never", "returns", a number, a status code, an error code, a route. Classify each change: NEW route, CHANGED rule, NEW error code, NEW env var, NEW webhook event, NEW NFR, CLARIFICATION. | classification table at the top of the addendum file |
| 7 to 11 | Checklist and decisions | Append `ADD-N` rows to `docs/spec-checklist.md` (flag `[C]` concurrency, `[S]` security; never renumber); for a CHANGED rule edit the original row and add `(changed by ADD-N)`. New error codes into `src/errors.ts` and checklist G15. New env vars into `docker-compose.yml` (default) and `src/config.ts`. Ambiguity: write the DECISIONS entry now. | checklist rows, DECISIONS entries |
| 11 to 17 | Tests first | Failing tests named `"ADD-N.x ..."` in the matching `tests/*.test.ts` (or `tests/addendum-N.test.ts`): happy path, every error code, precedence (401 > 404 > 403 > 400 > 409), tenant isolation 404, one concurrency test per `[C]` row. Run only them: `node --test --test-name-pattern="ADD-N" tests/*.test.ts`; they must fail for the right reason. | red tests |
| 17 to 27 | Implement | Schema (migration), then service, then route; reuse helpers (`requireMember`, pagination, `tx`); races in SQL; CHANGED rule in the shared function. | green new tests |
| 27 to 31 | Verify | `npm run typecheck && docker compose up -d --build && npm test`, then `npm run test:conc` if `[C]`, `npm run load -- --only <route>` if a list route changed, fresh `down -v && up` boot if a migration was added (health < 60 s). | full suite green |
| 31 to 33 | Ship | Tick rows with refs, README (user-visible behaviour and limitations), HARNESS.md "Spec changes absorbed" row (received, merged, minutes). Commit `feat(addendum-NN): <summary>` with test + decision + checklist together; push immediately. Then launch the gate in the background. | pushed commit |

## Picking reviewers

Always **Spec Lawyer** and **Grader**, plus the domain reviewer(s) below. Spawn on Sonnet, `run_in_background: true`, from the template in [review-protocol.md](review-protocol.md) with the addendum file in place of the step file. Findings that arrive after the push are fixed in follow-up commits (each a new final commit: fix only blockers and majors).

| Addendum touches | Add reviewer | Why |
|---|---|---|
| orders, refunds, waitlist, check-in, inventory, any `[C]` row | Chaos Engineer | races, lock order, invariants after the change |
| auth, permissions, roles, new routes with ids, uploads, CSV, webhooks URL handling | Adversary | tenant isolation, mass assignment, SSRF |
| any list route, new query, new index, search | Load Breaker | p95 and plans on the seeded dataset |
| webhooks events, signing, codes, tokens, any crypto | Adversary + Cryptographer | secrecy, randomness, MAC construction |
| README, HARNESS, DECISIONS, structure only | Maintainer | docs and architecture score |
| anything large (more than 3 files) | Maintainer (after the push) | duplicated logic from rushed code |

**Gate filled prompt** (swap bracketed parts):

```
You are the [PERSONA] reviewer for Gatehouse addendum [NN]. Read .claude/agents/[agent].md for your method,
docs/addenda/[NN-slug].md for the raw addendum, my classification and the list of changes made, docs/SPEC.md
(the sections it changed), and docs/spec-checklist.md rows ADD-[NN].* plus any row marked "changed by ADD-[NN]".
The stack is running on http://localhost:8080 (do not restart it unless your method says so). Do not edit
files under src/, migrations/ or tests/. Write your report to docs/reviews/addendum-[NN]-[name].md using the
severity table in docs/plan/review-protocol.md. Every finding needs a repro. Also report any OLD behaviour that
the addendum changed and that is still implemented the old way (grep callers). Return a 5-line summary:
counts per severity and the top 3 findings.
```

## Where changes usually land (a guess map, not facts)

Use it to shorten the classify step. These are plausible themes only: confirm against the addendum text.

| If the addendum adds or changes | Touch | Watch for |
|---|---|---|
| a new error code or status | `src/errors.ts` table, checklist G15, every test helper's `expectErr` | exact spelling; precedence position |
| a new field on event, ticket type, order or ticket | migration, DTO/serializer (and its response schema), create/PATCH schema, CSV export columns, webhook DTO, README | `fast-json-stringify` silently drops fields not in the schema; webhook payloads must stay code-free |
| a new env var | `docker-compose.yml` default, `docker-compose.test.yml`, `src/config.ts`, README table | defaults must be set in compose |
| a new webhook event type | outbox `events` CHECK constraint (migration), route enum, `emitEvent` call site with a `dedupeKey`, DTO, W2 test, README | the CHECK on `webhooks.events` will reject the new type until the migration lands |
| a new list route | pagination helper (cursor scope), index migration, `scripts/load.ts` route, checklist L-row | default `limit` 50, oldest first, forged cursor 400 |
| a pricing or discount rule (promo codes, tax, fees) | order total computation, ledger amount, refund amount per ticket, free-order path (`total 0` is `paid`) | refunds must equal what was paid per ticket; `gross` must equal paid totals |
| a change to refunds (partial amounts, reasons) | refund service, ledger entry, order status transition, `order.refunded` payload | `refunded_cents` invariant I3 in `scripts/check-invariants.sql` |
| ticket transfer or holder change | ticket `holder_email`, `/me/tickets`, attendee search, CSV, check-in lookup | tenant and ownership checks; codes stay stable |
| waitlist behaviour (multi-quantity, notifications) | `promote()` only, never callers | lock order, the "released inventory goes to waitlist first" rule |
| a rate limit or quota | DB-backed counter like the login limiter, new `429 rate_limited` path | never a global limiter that breaks the load test |
| a new role or permission | access registry (`config.access`), permission matrix tests, precedence matrix | cross-tenant stays 404; role lacking power is 403 |
| a new NFR or latency target | `scripts/load.ts` route list and budget, indexes | rerun the seeded dataset, not an empty DB |
| a clarification only | a test and, if our reading was wrong, a one-line fix | still log it as a row so the checklist stays the contract |

## Template: Addendum 1 (required)

Copy into `docs/addenda/01-<slug>.md` under the raw text; fill as you go. Times are ET.

```markdown
# Addendum 1: <title from the organiser>
- Received: HH:MM (git commit `<sha>` "docs: addendum 01 raw")
- Merged: HH:MM (commit `<sha>`), minutes: <n> (budget 30)
- Replaces full spec: yes/no (old copy at docs/SPEC.prev.md)

## Raw text
<pasted verbatim above this line, unedited>

## Classification
| # | Quote or rule | Kind (NEW route / CHANGED rule / NEW error code / NEW env var / NEW webhook event / NEW NFR / CLARIFICATION) | Code areas | [C]/[S] |
|---|---|---|---|---|
| 1 | | | | |

## Contradictions with existing decisions or locked research
| Existing entry | Addendum says | Resolution (entry marked SUPERSEDED by ADD-1, or note) |
|---|---|---|

## Checklist rows added (docs/spec-checklist.md, section ADD-1)
- [ ] ADD-1.1 ...

## DECISIONS added
- D-A1.1 ...

## Tests (named "ADD-1.x ...")
| Row | Test file | Covers (happy, each error code, precedence, tenant 404, concurrency) |
|---|---|---|

## Implementation notes
- Migration: `migrations/NNN_addendum_1.sql` (additive, IF NOT EXISTS) or none
- Shared functions changed: ...
- Callers grepped for old behaviour: <command and result>

## Verification
- typecheck: ok | full suite: ok | conc: ok/na | load route: ok/na | fresh boot < 60 s: ok/na
- Unresolved rows (shipped open): none | <row, reason, DECISIONS id>

## Review gate
| Reviewer | Report | blocker/major/minor | Fixed in |
|---|---|---|---|
| Spec Lawyer | docs/reviews/addendum-01-spec-lawyer.md | | |
| Grader | docs/reviews/addendum-01-grader.md | | |
| <domain> | | | |
```

## Template: Addendum 2 (optional bonus)

If the second addendum is flagged optional or bonus, decide **go or no-go in the first 3 minutes**, and write the decision into the file before doing any work.

```markdown
# Addendum 2 (optional bonus): <title>
- Received: HH:MM | Decision: GO / NO-GO / PARTIAL (decided at HH:MM)

## Go or no-go (all must hold for GO)
- [ ] Core scored build is green and pushed (steps 0 to 9 done, no open blocker)
- [ ] Estimated work <= 20 minutes (classify first; count touched files and migrations)
- [ ] No change to an existing contract (additive only), or the change is required by the text
- [ ] Time left before 18:30 freeze >= 45 minutes (or step 10 not yet started)
- [ ] It does not delay the step 10 sweep: if it does, NO-GO and say so in HARNESS.md
PARTIAL = implement only the rows that are additive and testable in the budget; log the rest as open with a DECISIONS entry.

## Raw text, Classification, Checklist rows (ADD-2), DECISIONS, Tests, Implementation, Verification, Review gate
<same sections as Addendum 1>

## If NO-GO or PARTIAL
- Reason: <time | risk to contract | scoring unclear>
- Rows not done: ...
- Where documented: README "Known limitations" and HARNESS.md "Spec changes absorbed" (status: skipped / partial)
```

For any further addendum (3, 4, ...) copy the Addendum 1 template and the same 30-minute budget.

## HARNESS.md log row (one per addendum, written in the ship step)

`| Addendum N | received HH:MM ET | merged HH:MM ET | minutes | rows added, rows open, commit sha, reviewers and counts |`

Also add a line per addendum to the "How skills and subagents were used" table (time, agent, purpose, outcome), because judges read the chat logs and this table is their index.

## Pitfalls that cost the most time

1. Starting to code from a skim: read the text twice, classify first.
2. Editing an applied migration: add a new one.
3. Fixing one caller of a CHANGED rule: grep all callers, fix the shared function.
4. Forgetting the checklist row and the README line, then losing the docs points.
5. Leaving the suite red between commits: use a short-lived branch only if the work exceeds 30 minutes, merge after green.
6. Running a full load or chaos session inside the 30 minutes: only the touched route, the rest after the push.
