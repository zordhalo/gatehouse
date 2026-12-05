# Step 5-7 gate: Adversary

Target: live stack `http://localhost:8080` (no restart by this persona), steps 5 (refunds, ledger, cancel),
6 (waitlist), 7 (check-in, attendees, CSV, covers). Checklist: probe lists in `docs/plan/step-05/06/07-*.md`.
Scripts were throwaway (kept out of the repo). Severity uses `docs/plan/review-protocol.md`
(blocker / major / minor / note; the judges' critical/high/medium/low map to blocker/major/minor/minor).

## Findings

| ID | Sev | file:line | Finding | Repro | Fix |
|---|---|---|---|---|---|
| B1 | **blocker** | `src/attendees/routes.ts:32` (parts loop), `src/app.ts:75-91` (error handler falls through to 500) | Four malformed multipart requests give `500 internal_error` on both `POST .../attendees/import` and `PUT .../cover` (needs owner or staff, so not an anonymous crash, but the spec says "The app must survive malformed input ... with a 4xx, never a 500", and an automated attacker deducts for any 500). (a) **11 non-file fields** (limit is 10; 101 fields correctly gives 413 via the parts limit, but 11 gives 500). (b) `Content-Type: multipart/form-data` **without a boundary**. (c) a **500-character boundary**. (d) a body **truncated before the closing boundary**. Server log for each: `unhandled error`, `errCode: ERR_STREAM_PREMATURE_CLOSE` for (a) and (d), uncoded `Error` for (b) and (c). The process stays healthy afterwards (`/api/health` 200). | (a) `B=zz; f() { printf -- "--$B\r\ncontent-disposition: form-data; name=\"f$1\"\r\n\r\nx\r\n"; }; { for i in $(seq 11); do f $i; done; printf -- "--$B\r\ncontent-disposition: form-data; name=\"file\"; filename=\"a.csv\"\r\n\r\nemail,name,ticket_type\r\n\r\n--$B--\r\n"; } \| curl -s -w '\n%{http_code}\n' -XPOST localhost:8080/api/orgs/$ORG/events/$EV/attendees/import -H "authorization: Bearer $OWNER" -H "content-type: multipart/form-data; boundary=$B" --data-binary @-` -> `500`. (b) same body with `-H "content-type: multipart/form-data"` -> 500. (c) `boundary=` + 500 `b` -> 500. (d) body `--zz\r\ncontent-disposition: form-data; name="file"; filename="a"\r\n\r\nemail` and no closing line -> 500. Same four on `PUT .../cover`. | In `filePart` wrap the `for await (const part of req.parts(...))` in try/catch: rethrow `AppError`; map `FST_REQ_FILE_TOO_LARGE`/`FST_FILES_LIMIT`/`FST_PARTS_LIMIT`/`FST_FIELDS_LIMIT` to 413; map everything else from the multipart stream (`ERR_STREAM_PREMATURE_CLOSE`, uncoded busboy errors, `FST_INVALID_MULTIPART_CONTENT_TYPE`) to `validation()` 400. Also consider raising `limits.fields` (extra form fields are harmless once ignored) so a client sending 11 fields is not rejected. Add `tests/multipart-abuse.test.ts` with the four bodies on both routes. |
| A2 | minor | `src/attendees/routes.ts:34` | A multipart part named `file` that has no `filename` is a busboy *field*, not a file, so `filePart` answers 400 for it. Clients that omit the filename (the Node `form-data` package called without `{filename}`, some HTTP libraries) get 400 for an otherwise valid upload. Spec: "multipart/form-data with a file field". | part `content-disposition: form-data; name="file"` (no filename) carrying valid CSV -> 400 `validation_error`. | If hidden-test clients matter, accept a non-file part named `file` too (bytes via `defCharset: 'latin1'` and a raised `fieldSize`), or leave and document. Low likelihood (curl, undici FormData, Python requests, supertest all send a filename). |
| A3 | minor | `src/covers/routes.ts:34-41` | The public cover route serves up to 5 MB from the database on every request, no `ETag`/conditional GET, `Range` is ignored (200 with the full body), `HEAD` is 404 (`exposeHeadRoutes: false`). Measured: 40 concurrent GETs of a 5 MB cover took 647 ms total and all 200, so it is not a practical amplification here, but it is the only unauthenticated route whose response is megabytes. | `curl -sI localhost:8080/api/events/$EV/cover` -> 404; `curl -s -o /dev/null -w '%{http_code}' -H 'range: bytes=0-9' localhost:8080/api/events/$EV/cover` -> 200 (full body, not 206). | Add `etag` from `updated_at` and answer `If-None-Match` with 304; optional. |
| A4 | note | `src/attendees/routes.ts:41-45` | `GET .../attendees` returns every ticket's `code` to any staff member. Codes are bearer credentials for entry, but staff can already check anyone in, and the CSV export correctly omits them. Mention in README threat model. | `GET .../attendees` items[0].code | none |

No other finding. What was tried and held:

## Probe log

### Refund IDOR and business logic (all held)

| Probe | Result |
|---|---|
| B's owner refunds A's order via A's path / via B's path | 404 / 404 (A's order still `paid`, tickets `valid` afterwards) |
| B refunds B's order naming A's ticket | 400 `validation_error` (no existence oracle: unknown id gives the same body) |
| staff / buyer / outsider refund, ledger, event cancel on A | 403 / 404 / 404 for all three routes |
| refund twice, refund void, refund checked-in, duplicates, 1,000 duplicate ids | 409 / 409 / 409 / de-duplicated 201 / 201 |
| 1,001 distinct ids, `[]`, `5`, `[1]`, `[null]`, `{}` body, array body | 400 each |
| `__proto__` key in JSON, bad JSON, 1.1 MB body | 400 / 400 / 413 `payload_too_large` |
| key replay across orders and users | 409 `idempotency_conflict` (hash includes the order id) / independent (scope is per user) |
| key with spaces, quotes, semicolon; key with a non-ASCII char | 201 / 400 |
| body fields `amount_cents`, `org_id`, `order_id` | ignored (T05-20) |
| concurrent refunds to drive the ledger negative | 20 keys on one ticket: one 201; `I8 over-refunded` empty |
| ledger tamper: `UPDATE`, `DELETE`, `TRUNCATE` via psql | rejected by triggers (T05-27); no HTTP route writes ledger rows (`grep -n "INTO ledger" src` = pay, refund, cancel only) |
| ledger visibility | staff 403, attendee/outsider 404, cursor of another org 400 |

### Cross-tenant matrix (tenant B's owner token against tenant A's ids): 18 requests, all 404

refund (both path variants), ledger, cancel (both), check-in (A's code through A's and B's path), attendees, attendees.csv,
import, cover PUT (each through A's path and through B's path with A's event id), `GET /orders/{A order}`,
waitlist `me`. A's order, tickets and ledger were unchanged afterwards.

### Event cancel abuse (held)

staff cancel 403, foreign cancel 404, re-cancel 409 `event_cancelled`, every mutation after cancel 409
`event_cancelled` (edit, publish, ticket type create), public routes 404, buy 404, check-in of a voided ticket 409
`ticket_void`, cover PUT on a cancelled event 409. Refund after cancel: 409.

### Multipart and uploads

| Probe | Import | Cover |
|---|---|---|
| 101 fields + file / 21 file parts | 413 / 413 | 413 / 413 |
| 11 fields + file | **500 (B1)** | **500 (B1)** |
| 2 KB field value (limit 1,024) | 200 (field ignored) | n/a (400 type) |
| NUL byte and `../../etc/passwd` in `filename` | 200, name never stored or echoed | 400 for non-PNG bytes; PNG bytes accepted (T07-42) |
| no boundary / 500-char boundary / truncated | **500 (B1)** | **500 (B1)** |
| garbage body with multipart header / empty body / urlencoded / text/plain / JSON / no content-type | 400 each | 400 each |
| `multipart/mixed`, quoted boundary, empty boundary, boundary with spaces | 400 / 200 / 400 / 400 | 400 / 200 / 400 / 400 |
| `File` instead of `file`, duplicate `name=`, no content-disposition, nested multipart, base64 transfer encoding, bare-LF line endings | 400 each | 400 each |
| 20 KB filename, 200 extra part headers, 64 KB part header, `filename*=UTF-8''%ZZ` | 200 each (ignored) | 400 `unsupported_media_type` for my non-PNG body: the odd headers did not break parsing |
| 20 MB junk with a bad token / with an attendee token | 401 in 16 ms / 404 in 19 ms (stream never read) | same |
| 100 MB junk as owner | 413 in 305 ms, app RSS stayed 37 MiB | 413 in 241 ms |

### Cover sniffing and serving

PNG signature followed by `<script>`: stored as `image/png`, served with `content-type: image/png`,
`x-content-type-options: nosniff`, `content-security-policy: default-src 'none'; sandbox`, `content-disposition: inline`,
`cache-control: no-cache` (safe: cannot execute). JPEG signature + HTML tail: `image/jpeg`. GIF, BMP, ZIP (`PK`), one
byte, lone `FF`, SVG, PDF, WebP, 5-byte PNG prefix: 400 `unsupported_media_type`. A real PNG sent as `evil.html` /
`text/html`: accepted and served as `image/png`. Draft and cancelled covers: 404 publicly. 5,242,880 bytes 200,
5,242,881 and 6 MB 413, the previous cover survives a rejected upload.

### CSV import and export

| Probe | Result |
|---|---|
| invalid UTF-8 (`FF FE`, `ED A0 80`) | 400 `File must be UTF-8` |
| NUL in a cell / in the header | row error `invalid name` / 400 |
| unterminated quote, 1 MB single cell, 1M newlines, 1M commas | 200 with row errors / 200 / 200 (0 rows) / 200; each in under 100 ms, no CPU spike |
| duplicate header, reordered header with caps, extra column, CR-only line endings | 400 / 200 / 200 / 200 |
| SQL strings in `ticket_type`, name, email | stored or rejected as data, no error; `tickets` table intact |
| email of 254 chars / name of 201 chars | accepted / `invalid name` |
| RTL override and emoji in name | accepted, round-trips |
| 1,000 valid rows with blank lines between | 200 imported 1000 |
| formulas as names (`=HYPERLINK(..)`, `+cmd\|' /C calc'!A0`, `@SUM(1)`, `-1+1`, TAB, CR, leading spaces) and `+evil@x.example`, `=cmd\|calc` as ticket type | exported with a leading `'`; scan of all 1,013 export lines: 0 cells begin with `= + - @ TAB CR` or whitespace then one of those |
| export headers | `text/csv; charset=utf-8`, `attachment; filename="attendees.csv"`, `nosniff`; `code` is not exported |

### `?q=` on attendees

`%`, `_`, `\`, `.*`, `(`, `[a-z]`, `' OR 1=1--`, NUL, `İ`, `ß`, 100 chars: 200 and literal matching only. 101 chars,
`q[]=a`, repeated `q`: 400. 100 KB value: 431 (Node header limit) with the standard envelope. No full-table leak (`%`
matched only names containing a percent sign).

### Ticket code enumeration

300 requests each to check-in with: an unknown code, another org's real code, an already-checked-in code, a 63-character
prefix of a real code: medians 0.88 / 0.90 / 0.89 / 0.77 ms, p95 1.3-1.8 ms. All 404 or 409 bodies identical for
unknown and foreign codes. No timing or message oracle. Codes are 64 hex characters.

### Secrets

`docker compose logs app`: no card numbers, no `bearer`, none of 300 newest ticket codes; logger redacts
`authorization`, `*.code`, `*.secret`, `*.card_number`. Webhook outbox: 887 rows across the five event types, none
contains `"code"`. Responses to non-owners never include other tenants' data.

### Mass assignment and HTTP shape

Unknown body fields are ignored on refunds, check-in, waitlist (T05-20, T06-13). Oversized and malformed headers return the standard envelope (431/400).
