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
