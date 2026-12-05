| Step | Reviewer | Severity | Finding | Where | Status |
|---|---|---|---|---|---|
| 0 | maintainer | major | README placeholders (Performance, Security notes, Known limitations, Architecture details) | README.md | open: fill in step 10 |
| 0 | maintainer | major | DECISIONS entries are proposals until proven | DECISIONS.md | fixed: marked (proposed), unmeasured claims reworded |
| 0 | maintainer | major | chat-log script globbed the private planning session | scripts/save-chat-log.sh | fixed: only *zGithub-gatehouse* sessions; planning log exported by hand, redacted |
| 0 | maintainer | major | scan-secrets missed env-style secrets | scripts/scan-secrets.sh | fixed + T00-26 test |
| 0 | maintainer | major | manual rows unrecorded | tests/harness.test.ts | fixed: T00-04, T00-26 automated |
| 0 | grader | major | api() had no timeout and followed redirects | tests/helpers.ts | fixed: redirect manual + 15 s timeout, T00-06b |
| 0 | grader | major | expectError accepted extra keys in error, null error, empty message, non-JSON content-type | tests/helpers.ts | fixed + 4 new assertions in T00-10 |
| 0 | grader | minor | empty token, histogram vs fanOut, two-owner setup | tests/helpers.ts | fixed |
| 0 | grader | minor | eventBody/ticketTypeBody builders for negative tests | tests/helpers.ts | open: add in step 3 |
| 1 | spec-lawyer+adversary | blocker | router/socket errors (bad %-encoding, 431, malformed HTTP) bypassed the envelope and headers, leaked FST_ codes | src/app.ts | fixed: frameworkErrors + clientErrorHandler; T01-07/09 now assert envelope |
| 1 | spec-lawyer | major | org membership ran after body parse, so 400/413 beat 404/403 | src/http/access.ts | fixed: moved to onRequest; SL-2 unit test |
| 1 | chaos-engineer | major | jit on, parallel workers 2, /dev/shm 64M, no grace periods | docker-compose.yml | fixed: jit=off, parallel=0, shm 256mb, stop_grace_period |
| 1 | spec-lawyer | major | no verify-step01.sh; shell rows T01-14..21,24 only run by hand | scripts/ | open: rows verified by hand 12:10 (health 8 s, restart, db restart, SIGTERM 0, uid 1000, no leaks); script deferred to step 10 |
| 1 | maintainer | major | app.ts holds parser/error handler/logger; tests misfiled | src/app.ts, src/lib/ids.test.ts | deferred: cosmetic split, step 10 if time |
| 1 | maintainer | major | README/DECISIONS paths and step-01 decisions missing | README.md, DECISIONS.md | open: step 10 docs pass |
| 2 | all four | none | gate clean: 0 blocker/major; 14 races, 32 grader tests green | docs/reviews/step-02-*.md | n/a |
| 2 | chaos | minor | org row FOR UPDATE blocks FK key-share from event inserts | src/orgs/routes.ts | fixed: FOR NO KEY UPDATE |
| 2 | adversary | minor | lone surrogate in names stored as U+FFFD | src/http/validate.ts | fixed: isWellFormed (tsconfig es2024) |
| 2 | chaos | minor | owner swap gave 403 not 409 in 1/40 rounds under load | src/orgs/routes.ts | accepted: sequential arrival (D49) |
| 2 | spec-lawyer | note | 11th login is 429 (D47) | src/auth/routes.ts | accepted |
| 3 | all three | none | gate clean: 0 blocker/major; 33 grader tests green | docs/reviews/step-03-*.md | n/a |
| 3 | spec-lawyer+adversary | minor | unknown ?org= skipped limit/cursor checks | src/events/routes.ts | fixed (D57) |
| 3 | spec-lawyer+adversary | minor | year 9999 instant serialized as +010000 | src/http/validate.ts | fixed (D57) |
| 3 | adversary | minor | public event exposes opaque org_id | src/events/dto.ts | accepted: opaque id, no oracle |
| 2-3 | spec-lawyer | minor | spec-checklist rows unticked | docs/spec-checklist.md | open: step 10 docs pass |
| 4 | chaos-engineer | major | one un-releasable overdue order wedged the sweeper forever (poison fixture, 23514) | src/services/sweeper.ts | fixed: set-based expireDue + held clamp (D76); fixture fixed |
| 4 | spec-lawyer | major | event detail `remaining` counted overdue unswept holds | src/events/routes.ts | fixed: sweepEvent on detail reads (D76) |
| 4 | spec-lawyer | major | quantity > 1000 gave validation_error, spec says max_per_order_exceeded | src/orders/routes.ts | fixed (D76) |
| 4 | load-breaker | major | sweepEvent expired holds serially (2.9 s at 1,500 overdue) | src/orders/core.ts | fixed: batches of 500 in one txn |
| 4 | chaos-engineer | minor | paid_at can land up to 7 ms after expires_at | src/orders/routes.ts | fixed: one clock read guards the paying UPDATE |
| 4 | spec-lawyer | minor | GET order decides lazy expiry with the JS clock | src/orders/routes.ts | open: step 10 |
| 4 | all | note | 33 grader tests green; no oversell/double charge/ledger drift; worst p95 148 ms | docs/reviews/step-04-*.md | n/a |
| 7 | builder | note | import trims cell whitespace; newline in a name is rejected (control char) | src/attendees/routes.ts | decided (D73) |
| 5-7 | adversary | blocker | 4 malformed multipart bodies gave 500 on import and cover | src/attendees/routes.ts | fixed: filePart maps stream/busboy errors to 400, size to 413 |
| 5-7 | spec-lawyer | major | invalid_order_state unreachable for pending/cancelled/expired orders | src/refunds/routes.ts | fixed: order state before ticket membership (D64 amended) |
| 5-7 | spec-lawyer | minor | empty cover file gave validation_error, spec says unsupported_media_type | src/covers/routes.ts | fixed |
| 5-7 | chaos-engineer | minor | lock/statement timeouts (55P03, 57014) surface as 500 | src/app.ts | open: step 10 (map to 503) |
| 5-7 | spec-lawyer | minor | free-order refunds write no ledger entry | src/refunds/routes.ts | accepted: D65 (free orders never touch the ledger) |
| 5-7 | all | note | 48 grader tests green; 4 storms, ledger recompute clean; no concurrency defect | docs/reviews/step-05-07-*.md | n/a |
| A | grader+spec-lawyer+adversary+chaos | blocker | lead POST team member without user_id -> 500 (undefined SQL param) | src/teams/routes.ts | fixed (4d23794): 400 once the lead's right is proven |
| A | grader+spec-lawyer | major | 400 before 403 on unparseable bodies in team routes | src/teams/routes.ts | fixed (4d23794): parseLater, D110 |
| A | adversary | major | owner-created webhook kept receiving everything after its creator was demoted/removed | src/orders/core.ts | fixed: owner status judged at fire time (D89b) + regression test |
| A | all | note | grader 40+ tests, races and isolation clean apart from the above | docs/reviews/addendum-01-*.md | n/a |
| B | grader+spec-lawyer | none | 73 grader tests green; 40-user mixed stress, invariants clean | docs/reviews/addendum-02-grader*.md, -spec-lawyer.md | n/a |
| B | spec-lawyer | minor | S-1..S-8 (idempotency vs invalid code order, /me/orders shape, seat label formula guard, docs) | various | accepted and documented (D112); transfer code leak fixed earlier (D108b) |
| B | chaos-engineer | major | parallel reads right after expiry saw holds another sweep was releasing (SKIP LOCKED) | src/orders/core.ts sweepEvent | fixed: read paths wait for the concurrent sweep to commit + tests/conc/sweep-read.test.ts |
| B | adversary | major | transfer response leaked the new code to the previous holder | src/tickets/routes.ts | fixed (b4e29c9, D108b) |
| B | adversary | minor | promo codes not rate limited; holder identity = unverified email | README | accepted, documented as known limitations |
| 11 | cryptographer+spec-lawyer | major | withProofs had no try/catch: a signer error inside create/pay was a 500 (C4/M1) | src/crypto/pq.ts | fixed: proof omitted on failure; proofs moved out of create/pay |
| 11 | cryptographer | major | PQ signature not bound to a subscription: replayable to another receiver (C1) | src/webhooks/worker.ts | fixed: signs webhook_id.ts.body + X-Gatehouse-Webhook-Id (HMAC unchanged) |
| 11 | cryptographer+spec-lawyer | major | sealed secrets + missing key booted and failed silently; marker could be used as key (C3/M2) | src/crypto/secretbox.ts | fixed: boot refuses; marker without bytes unreadable |
| 11 | adversary | major | proofs amplified memory/storage on large free orders (A2) | src/crypto/pq.ts, src/orders/routes.ts | fixed: no proofs in stored create/pay bodies, 2k LRU |
| 11 | cryptographer | major | signing seed persisted in plaintext in app_config (C2) | src/crypto/pq.ts | fixed: seed from env only, boot fails without it |
| 11 | adversary | major | 4 KB header-limit receivers got 431 forever (A1) | src/webhooks/worker.ts | fixed: 431 -> same attempt retried HMAC-only |
| 11 | cryptographer | minor | lenient base64url seed decoding (C6) | src/config.ts | fixed: strict decode, exact length |
| 11 | spec-lawyer | minor | doc drift, missing DECISIONS entries, matrix rows without tests | docs | fixed docs + D-Q9; untested rows listed in POST-QUANTUM.md section 9 |
| A | grader test | minor | G55 asserted a legitimate add-first order was a bypass (flaky) | docs/reviews/addendum-01-grader.test.ts | corrected on pq-upgrade only (main unchanged after freeze) |
| 11 | adversary (follow-up) | major | a lost/replaced DEK row let boot succeed while sealed rows became permanently unreadable | src/crypto/secretbox.ts | fixed: boot verifies the DEK opens an existing sealed row, else refuses (checked end to end) |
