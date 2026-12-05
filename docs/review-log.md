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
