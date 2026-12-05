---
name: addendum
description: Absorb a Gatehouse spec addendum fast. Use when the user pastes or announces a new spec addendum or spec change. Runs diff, checklist update, decisions, failing tests, implementation, full suite.
---

# addendum

Follow `docs/addendum-playbook.md` exactly. Summary of the loop:

1. Save the raw text to `docs/addenda/NN-<slug>.md` with a receipt timestamp. Commit it alone.
2. Diff against the current spec; list every change as NEW route / CHANGED rule / NEW error code / NEW env var / NEW webhook / NEW NFR / CLARIFICATION. For CHANGED rules, grep code, tests and checklist for the old behaviour.
3. Append an `ADD-NN` section to `docs/spec-checklist.md` (flags [C]/[S]); edit changed rows in place with `(changed by ADD-NN)`; add error codes to `src/errors.ts`, env vars to `docker-compose.yml` and `src/config.ts`.
4. Write `DECISIONS.md` entries for anything ambiguous; mark superseded ones.
5. Show the user the proposed test list (names prefixed `ADD-NN.x`), then write the failing tests, confirm they fail for the right reason.
6. Implement: new migration file (never edit applied ones), service, route; fix shared functions not callers.
7. Run `npm run typecheck && npm test` (full), plus `npm run test:conc` for [C] rows; fresh-boot check if a migration was added.
8. Tick checklist rows with test refs, update README/HARNESS.md (spec changes absorbed table: received, merged, minutes), commit `feat(addendum-NN): ...`, push.

Budget 30 minutes. If a rule is still unresolved at 30, ship the rest, record the gap in DECISIONS.md, and move on.
