# Addendum playbook (target: absorbed in < 30 minutes)

Addenda are part of the scored spec and arrive mid-event. Speed matters because every minute lost here is also lost speed score. Do not start coding from a skim.

## 0. On arrival (2 min)
1. Save the addendum verbatim: `docs/addenda/NN-<slug>.md` (paste raw text, add received timestamp in the first line). Commit alone: `docs: addendum NN raw`. This also timestamps it for judges.
2. If the addendum is a full new SPEC.md, save as `docs/SPEC.md` and keep the old as `docs/SPEC.prev.md` for diffing.

## 1. Diff (5 min)
3. Full replacement: `diff -u docs/SPEC.prev.md docs/SPEC.md > docs/addenda/NN.diff`; read the diff only. Partial addendum: read it twice, list every sentence that contains "must", "never", "returns", a number, a status code, an error code, or a new route.
4. Classify each change: NEW route, CHANGED rule (old behaviour now wrong), NEW error code, NEW env var, NEW webhook event, NEW NFR, CLARIFICATION (no code change, only a test). Write the list at the top of `docs/addenda/NN-<slug>.md`. A CHANGED rule is the dangerous one: find every place it applies with `grep` on the old behaviour (code AND tests AND checklist).
5. Anything contradicting an existing DECISIONS.md entry: the addendum wins, mark the old entry `SUPERSEDED by addendum NN`.

## 2. Checklist and decisions (4 min)
6. Append section `ADD-NN` to `docs/spec-checklist.md`, one row per testable rule, flagged [C]/[S] (never renumber old rows). For CHANGED rules edit the original row and add `(changed by ADD-NN)`.
7. New error codes go into the error table in `src/errors.ts` and G15 in the checklist. New env vars go into `docker-compose.yml` with default AND `src/config.ts`.
8. Ambiguity? Pick the safest reading, add a `DECISIONS.md` entry now (not later). Do not email the organiser; the hidden tests only check defined behaviour.

## 3. Tests first (6 min)
9. Write failing tests named `"ADD-NN.x ..."` in the matching `tests/*.test.ts` (or `tests/addendum-NN.test.ts` if cross-cutting). Cover: happy path, each error code, precedence (401>404>403>400>409), tenant isolation 404, and one concurrency test if the row is [C].
10. Run only the new tests: `node --test --test-name-pattern="ADD-NN" tests/*.test.ts`. They must fail for the right reason (404/501, not a typo in the helper).

## 4. Implement (10 min budget, extend if large)
11. Schema first: new migration file `migrations/NNN_addendum_NN.sql`, never edit an applied migration (a restart with data would diverge). Idempotent (`IF NOT EXISTS`).
12. Then service, then route. Reuse the existing helpers (`requireMember`, pagination, `tx`). Race rules done in SQL.
13. If a CHANGED rule: fix the shared function, not each caller (grep callers).
14. Delegate parallel pieces to Sonnet subagents only if they touch different files (route A vs route B); never two builds at once.

## 5. Verify (4 min)
15. `npm run typecheck && docker compose up -d --build && npm test`. Full suite, not just new tests: CHANGED rules break old ones.
16. If concurrency rows: `npm run test:conc`. If a list route was added or changed: run `npm run load` for that route.
17. Fresh boot check if a migration was added: `docker compose down -v && docker compose up -d`, health < 60s.

## 6. Ship (2 min)
18. Tick checklist rows with test refs, update README feature/limitations list if user visible, add the addendum to HARNESS.md's "spec changes absorbed" log (time received, time merged, minutes taken).
19. Commit `feat(addendum-NN): <summary>` (include test + decision + checklist in same commit), push immediately.

## Timeboxes and escape hatches
- Past 30 min with one rule unresolved: ship everything else, leave that row `[ ]` with a `DECISIONS.md` note, move on. Partial credit beats late commit.
- Keep the working tree releasable: never leave main red; use a short-lived branch only if an addendum needs > 30 min, merge after green.
- Prompt template for the agent: "Read docs/addenda/NN-*.md and docs/spec-checklist.md. Follow docs/addendum-playbook.md steps 3-6: update the checklist, add DECISIONS entries, write failing tests, stop and show me the test list before implementing."
- Use the `addendum` skill (`.claude/skills/addendum/SKILL.md`) which encodes this loop.
