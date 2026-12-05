# Step 11: Post-quantum upgrade (bonus, after the scored build is frozen)

← [master](README.md) · [review protocol](review-protocol.md) · prev: [step 10](step-10-hardening-docs.md) · next: none (see [addenda](addenda.md) if a late addendum arrives)

## Goal

Add post-quantum cryptography where it is honestly useful, **without touching the runtime contract**: the spec-required `X-Gatehouse-Signature: sha256=<hex>` (HMAC-SHA256 over `timestamp + "." + raw_body`) and every response shape stay byte-identical. All PQ behaviour is additive, off by default in the default `docker-compose.yml`, enabled only by a separate `docker-compose.pq.yml`, and developed on a local branch that is never merged into the frozen `main`. Deliverables: ML-DSA-65 webhook signatures with a public-key endpoint, hybrid TLS verification for outbound webhooks, optional offline-verifiable ticket proofs, optional ML-KEM-wrapped at-rest encryption of webhook secrets, and `docs/POST-QUANTUM.md` with an honest threat model.

**Hard rules for this step**

1. Do not start until step 10 is finished: commit B pushed, fresh-clone check green, submission email sent by Lucas.
2. Work on a **local** branch `pq-upgrade` created from the submitted SHA. **Do not push any branch before 19:00:01 ET.** Commits pushed after 19:00 are ignored by scoring, so a late push cannot move the speed score; an earlier push of any branch could be read as a later "final commit". Never merge into `main` (Lucas decides after the event whether the branch is shown).
3. Default compose behaviour must stay identical to the scored build. Any PQ failure falls back to the classical behaviour; the HMAC header is never dropped or delayed because of a PQ error.

## Time box

About 75 minutes, any time after the email is sent (target 18:50 to 20:05). Effort order is by value per minute: (c) 10 min, (a) 25 min, (b) 20 min, (d) 20 min. Stop at the first red regression run; a half-finished feature is deleted from the branch, not left flag-guarded.

## Spec sections

- "Webhooks" (Delivery: headers `X-Gatehouse-Timestamp`, `X-Gatehouse-Signature: sha256=<hex>`, payload shape, no ticket codes, redirects, retries, `WEBHOOK_ALLOWED_HOSTS`). These must not change.
- "Runtime contract" (all routes under `/api`, JSON, error format, pagination, `Z` timestamps, env vars), "Domain model" (Ticket `code`), "Orders and payments" (Tickets: code >= 128 bits), "Non-functional requirements" (no hardcoded credentials, no secrets in logs).
- Everything not named is out of scope: a PQ change that alters any spec-visible behaviour is a defect.

## Research to read

- [02-security.md](../research/02-security.md) §4 (HMAC signing), §2.3 (tokens), §7 (secrets), §3.4 (delivery TLS and `lookup`).
- [03-time-webhooks-jobs.md](../research/03-time-webhooks-jobs.md) §B3 to §B5 (outbox body bytes, worker `post()`), and [step 08](step-08-webhooks.md) (what was built: `src/webhooks/{signing,http,worker,dto}.ts`).
- [00-build-plan.md](../research/00-build-plan.md): `node:26-alpine`, scrypt, sha256 token hashes.
- Node docs via Context7 `/websites/nodejs_api`: `crypto.sign`/`verify` (algorithm `null` for ML-DSA, `context` option), `crypto.encapsulate`/`decapsulate`, `tls.createSecureContext` `ecdhCurve`.
- Standards to cite (check status before quoting): FIPS 203 (ML-KEM), FIPS 204 (ML-DSA), FIPS 205 (SLH-DSA), RFC 5869 (HKDF), the IETF hybrid TLS key agreement draft for X25519MLKEM768, the IETF draft for JOSE/COSE algorithm keys (`kty: AKP`).

## API verification (done while writing this plan)

Run in `docker run --rm node:26-alpine node ...` (the runtime image). **Re-run it in Instruction 1; if any row differs, drop the dependent feature.**

| Check | Result on node v26.14.0, OpenSSL 3.5.9 |
|---|---|
| `crypto.generateKeyPairSync` | `ml-dsa-44`, `ml-dsa-65`, `ml-dsa-87`, `slh-dsa-sha2-128s`, `slh-dsa-shake-128f`, `slh-dsa-sha2-256f`, `ml-kem-512`, `ml-kem-768`, `ml-kem-1024`, `x25519`, `ed25519` all succeed |
| ML-DSA-65 `crypto.sign(null, data, priv)` / `verify` | works; signature 3,309 bytes (4,412 base64url chars); tampered message fails; `sign('sha256', ...)` throws `ERR_OSSL_INVALID_DIGEST` (algorithm must be `null`); signing is randomised (two signatures differ) |
| `context` option | `sign(null, data, {key, context})` and `verify(null, data, {key, context}, sig)` work, wrong context fails, context longer than 255 bytes throws `ERR_OUT_OF_RANGE` |
| Key export/import | public SPKI DER 1,974 B, `raw-public` 1,952 B; private PKCS8 DER 54 B (seed only), `raw-seed` 32 B; `createPrivateKey({key: seed, format: 'raw-seed', asymmetricKeyType: 'ml-dsa-65'})` round-trips (public key identical); `createPublicKey({key: rawBuffer, format: 'raw-public', asymmetricKeyType: 'ml-dsa-65'})` works; JWK export is `{kty: 'AKP', alg: 'ML-DSA-65', pub: <base64url, 2,603 chars>}` and `createPublicKey({key: jwk, format: 'jwk'})` verifies |
| Speed (one core, laptop VM, sync API) | sign about 0.52 ms, verify about 0.10 ms, keygen about 0.10 ms; async callback form uses the libuv threadpool |
| ML-KEM-768 `crypto.encapsulate(pub)` / `decapsulate(priv, ct)` | works: ciphertext 1,088 B, shared key 32 B, secrets match; public SPKI 1,206 B; private `raw-seed` 64 B and re-importable; ML-KEM-512/1024 also present |
| ML-KEM to AES-256-GCM envelope | `hkdfSync('sha256', sharedKey, salt, info, 32)` then `aes-256-gcm` with AAD round-trips |
| SLH-DSA | available: `slh-dsa-sha2-128s` signature 7,856 B, verifies; shake variants present (too large for our uses: documented only) |
| WebCrypto | `crypto.subtle.generateKey({name: 'ML-DSA-65'}, ...)` works |
| Hashes | `sha3-*`, `shake128`, `shake256` present |
| `process.versions.openssl` | `3.5.9` |
| TLS groups | `tls.DEFAULT_ECDH_CURVE` is `'auto'`; `ecdhCurve` accepts `X25519MLKEM768`, `SecP256r1MLKEM768`, `SecP384r1MLKEM1024`, `MLKEM768`, `X25519` |
| TLS handshake, Node client and server with defaults | negotiates **`X25519MLKEM768`** with no configuration (`getEphemeralKeyInfo()` on the client socket: `{type: 'TLSGroup', name: 'X25519MLKEM768'}`) |
| `https.request({ecdhCurve})` | the option passes through: `'X25519MLKEM768:X25519'` negotiates the hybrid group against a hybrid-capable server; `'X25519'` negotiates classical |
| Hard-pinning the hybrid group | client `X25519MLKEM768` only against a server offering only `X25519` fails the handshake (alert 40): **never pin without a classical fallback** |
| Certificates | the test certificate was ECDSA P-256: authentication in TLS is still classical (see threat model) |

## Threat model (honest)

What is **already** quantum-resistant, so there is nothing to upgrade:

| Asset | Primitive today | Quantum effect | Verdict |
|---|---|---|---|
| Webhook signature | HMAC-SHA256, 256-bit random key | Grover halves the exponent: about 128-bit | fine, spec-required, stays exactly as is |
| Bearer tokens, ticket codes (192-bit), ids (128-bit) | CSPRNG output, sha256 at rest for tokens | preimage about 2^128 with Grover; online guessing is not accelerated by Grover | fine |
| Cursors | HMAC-SHA256 | as for HMAC | fine |
| Passwords | scrypt N=2^14, salted | Grover helps only a guessing search; memory-hardness blunts it; password entropy dominates | unchanged; quantum is not the weak point |
| Gatehouse app code | **no asymmetric cryptography at all** | none | nothing to migrate |

Where quantum matters (Shor breaks RSA and elliptic-curve key exchange and signatures):

| Exposure | Risk | What we do |
|---|---|---|
| TLS key exchange for outbound webhook HTTPS and for whatever terminates TLS in front of `:8080` in production | **harvest now, decrypt later** of payloads and of the one-time webhook secret in the registration response | outbound: Node 26 already negotiates `X25519MLKEM768`; verify and document (c). The inbound TLS terminator is the operator's job: document it. The compose stack serves plain HTTP. |
| TLS authentication (certificate chains, ECDSA/RSA) | only an active attacker with a quantum computer at connection time; not a recording attack | out of our hands (CA ecosystem); note it |
| Webhook authenticity | HMAC is symmetric: whoever holds the secret (receiver, any leak at the receiver) can forge; no non-repudiation | **new capability**, not a quantum fix: ML-DSA signature verifiable with a public key (a) |
| Long-lived ticket credentials | forgery of a ticket proof matters only if a quantum computer exists before the ticket expires; low | optional offline-verifiable proof (b) |
| DB dump leak of plaintext webhook secrets | **classical** threat, unrelated to quantum | AES-256-GCM envelope (d); the ML-KEM layer adds crypto-agility, not strength |

Said plainly: (a), (b), (c), (d) cost effort and add attack surface; they gain zero hidden-test points and zero scored security points. They are worth doing because they add real capabilities (public verifiability, offline verification, key separation) and prepare the migration path, and because (c) is nearly free. None of them replaces a primitive that is broken by quantum computers today, because there is no such primitive in this application.

## Ranking by value over effort

| Rank | Feature | Value | Effort | Contract risk |
|---|---|---|---|---|
| 1 | (c) hybrid TLS for outbound webhooks | real HNDL protection of payloads when the receiver speaks TLS; mostly already the default | 10 min (verify, optional env, doc, test) | none (transport only) |
| 2 | (a) ML-DSA-65 webhook signature + key endpoint | public verifiability and non-repudiation; the most demonstrable | 25 min | low if additive, flag off by default; header size 4.4 KB |
| 3 | (b) ML-DSA ticket proof | offline verification by door scanners; size limits it (see caveats) | 20 min | low (extra field, flag off by default, never in webhooks or attendees) |
| 4 | (d) ML-KEM-wrapped DEK for webhook secrets | at-rest protection comes from AES-GCM; KEM adds agility only | 20 min | low (storage only, flag off by default) |

## Prerequisites

- Step 10 complete as above; local clone clean on the submitted SHA; Docker running; Context7 reachable for the Node docs.
- Test infrastructure from steps 0 to 9 (`tests/helpers/receiver.ts`, test compose override, `npm test`, `test:conc`, `test:slow`).

## Files to create or change

```
docs/POST-QUANTUM.md                   threat model, verified APIs, formats, key management, limits, receiver snippet
docker-compose.pq.yml                  override: PQ_WEBHOOK_SIGNING=on, PQ_TICKET_PROOF=on, WEBHOOK_SECRET_ENCRYPTION=on (NO key material)
scripts/pq-probe.mjs                   the API verification above, runnable with docker run
src/config.ts                          flags: PQ_WEBHOOK_SIGNING, PQ_TICKET_PROOF, WEBHOOK_SECRET_ENCRYPTION, WEBHOOK_TLS_GROUPS, key env names
src/crypto/pq.ts                       key loading, pqSign/pqVerify with context, kid, publicJwk, KEM wrap/unwrap helpers
src/crypto/pq.test.ts                  unit tests for every helper, tamper, context, size, determinism of kid
src/crypto/secretbox.ts                AES-256-GCM seal/open for webhook secrets with the DEK from pq.ts (feature d)
src/webhooks/signing.ts                add optional signPq(); sign() unchanged
src/webhooks/http.ts                   add `ecdhCurve` option for https from WEBHOOK_TLS_GROUPS (feature c); log negotiated group at debug
src/webhooks/worker.ts                 attach X-Gatehouse-Signature-PQ and X-Gatehouse-Key-Id when flag on (async sign, never blocking HMAC)
src/routes/wellknown.ts                GET /api/.well-known/gatehouse-webhook-keys (public)
src/services/tickets.ts                optional `proof` on buyer-facing ticket serializers when flag on
migrations/NNN_pq.sql                  webhooks.secret_enc bytea NULL, secret_key_version int NULL; app_config rows are created at runtime
tests/pq/*.test.ts                     matrix below
tests/pq/contract-unchanged.test.ts    golden comparison, flags off and flags on
```

## Instructions

1. **Branch and re-verify (5 min).** `git switch -c pq-upgrade <submitted-sha>`. Run `docker run --rm -i node:26-alpine node - < scripts/pq-probe.mjs` (copy the verification above into the script: key generation per algorithm, ML-DSA sign/verify with context, ML-KEM encapsulate/decapsulate, TLS group negotiation on a throwaway local server). Paste the output into `docs/POST-QUANTUM.md` "Verified on". Any failing row removes its feature from this step.
2. **Flags and key material (`src/config.ts`, `src/crypto/pq.ts`).** All flags default `off`. `docker-compose.yml` is **not edited**; `docker-compose.pq.yml` is a compose override that sets the flags and nothing else. **No key is ever committed** (NFR: no hardcoded credentials):
   - ML-DSA signing key: `GATEHOUSE_PQ_SIGNING_SEED` (32 bytes, base64url) if set, else generate once with `crypto.randomBytes(32)` and persist in `app_config` (insert-if-absent, same pattern as the cursor secret), so restarts keep the key. Derive the keypair from the seed with `createPrivateKey({key, format: 'raw-seed', asymmetricKeyType: 'ml-dsa-65'})` and `createPublicKey(priv)`.
   - `kid` = base64url of the first 16 bytes of SHA-256 over the raw public key (stable, derived, not secret).
   - ML-KEM key (feature d): `GATEHOUSE_PQ_KEM_SEED` (64 bytes, base64url) from the environment only; if feature d is on and the seed is missing, **fail at boot** with a clear message (never silently store plaintext).
   - Never log seeds, private keys, signatures, DEKs, or secrets; log only `{kid, alg, code}`.
3. **(c) Hybrid TLS for outbound webhooks (10 min).**
   1. In `http.ts` pass `ecdhCurve` to `https.request` from `WEBHOOK_TLS_GROUPS`, default **unset** (Node 26 already prefers `X25519MLKEM768`). The only recommended non-default value is `X25519MLKEM768:X25519`. Never configure a hybrid-only value (classical-only receivers would fail every delivery).
   2. At debug level log the negotiated group per attempt (`res.socket.getEphemeralKeyInfo().name`), not the host or URL.
   3. Test against a local `https` receiver (self-signed, `rejectUnauthorized` handled by a test-only agent option): hybrid-capable server negotiates `X25519MLKEM768`; a classical-only server (`ecdhCurve: 'X25519'`) still receives the delivery (fallback); an invalid group string fails at boot, not at delivery.
4. **(a) ML-DSA-65 webhook signature + key endpoint (25 min).**
   1. Signed input is **exactly the HMAC input**: the string `${timestamp}.${raw_body}` as bytes, signed with `crypto.sign(null, data, {key, context: Buffer.from('gatehouse-webhook-v1')})` (domain separation: a webhook signature can never verify as a ticket proof or any other message). Use the async callback form so signing runs on the threadpool.
   2. Headers added **only when `PQ_WEBHOOK_SIGNING=on`**: `X-Gatehouse-Signature-PQ: ml-dsa-65=<base64url signature>` (4,412 chars) and `X-Gatehouse-Key-Id: <kid>`. `X-Gatehouse-Timestamp`, `X-Gatehouse-Signature`, `X-Gatehouse-Event`, `X-Gatehouse-Delivery`, body bytes, retry behaviour: untouched. If signing throws or times out, log `{code}` and send the delivery with the classical headers only.
   3. `GET /api/.well-known/gatehouse-webhook-keys`, registered through the access registry as `public`: `200 {"keys":[{"kid","kty":"AKP","alg":"ML-DSA-65","use":"sig","pub":"<base64url raw public key>"}]}`, `Cache-Control: public, max-age=300`. It lists the current key and, after a rotation, the previous one for at least the retry horizon. It is a key-set document, not a list endpoint (no pagination; recorded in DECISIONS). With the flag off the route answers 404 `not_found` in the standard envelope.
   4. Receiver verification (goes in `docs/POST-QUANTUM.md`): `crypto.createPublicKey({key: Buffer.from(jwk.pub, 'base64url'), format: 'raw-public', asymmetricKeyType: 'ml-dsa-65'})` then `crypto.verify(null, Buffer.from(ts + '.' + raw), {key, context: Buffer.from('gatehouse-webhook-v1')}, Buffer.from(sig, 'base64url'))`. Receivers that ignore the new headers keep working with HMAC unchanged.
   5. Header size: 4.4 KB for one header. Note receivers or proxies with 4 KB per-header limits would reject the request: that is why the flag is off by default and why it is documented.
5. **(b) Optional offline ticket proof (20 min).**
   1. Field `proof` on ticket objects **only** in buyer-facing responses (order create, pay, order detail for the buyer, `/me/tickets`) and **only** when `PQ_TICKET_PROOF=on`. Never in attendees, CSV, check-in responses, or webhooks.
   2. `proof = base64url(ML-DSA-65 signature)` over the canonical string `gatehouse-ticket-v1|<ticket_id>|<event_id>|<sha256_hex(code)>` with `context = 'gatehouse-ticket-v1'`. The signature binds the ticket to the code without containing the code; a scanner that has `code`, `ticket_id`, `event_id`, `proof` and the public key verifies authenticity with no database. It proves the code was issued by Gatehouse; it cannot prove the ticket is unused or not void (that stays an online check or a synced void list). Sign at serialization time (async, cached per ticket id) or at issuance and store in a nullable column; pick the cache, store nothing new.
   3. Same key endpoint publishes the key (`use: "sig"`, same `kid`); verification snippet in the docs.
   4. Caveat to document: a 3.3 KB signature does not fit a QR code with the 32-char code (QR capacity is about 2.9 KB), so this field suits NFC, wallet passes and app deep links. The QR-friendly variant is a per-event signed manifest (one signature over the list of `{ticket_id, sha256(code)}`): note it as future work, do not build it.
6. **(d) ML-KEM-wrapped DEK for webhook secrets (20 min).**
   1. Envelope: at first boot with `WEBHOOK_SECRET_ENCRYPTION=on`, generate a 256-bit DEK, `crypto.encapsulate(kemPublicKey)` to get `{sharedKey, ciphertext}`, derive `KEK = HKDF-SHA256(sharedKey, salt = empty, info = 'gatehouse-secret-kek-v1', 32)`, AES-256-GCM-wrap the DEK (random 96-bit IV, AAD `'dek-v1'`), store `{kem_ct, iv, wrapped_dek, tag, version}` in one `app_config` row. At every boot: `crypto.decapsulate(kemPrivateKey, kem_ct)` once, unwrap the DEK, keep it in memory only.
   2. Each webhook secret: `AES-256-GCM(DEK, random 96-bit IV, AAD = webhook id)`, stored in `webhooks.secret_enc` (`iv || tag || ct`) with `secret_key_version`; the existing NOT NULL `secret` column holds the literal `enc:v1` (no schema loosening, no plaintext). The worker opens the secret per delivery; the create route still returns the plaintext secret once.
   3. Reading: if `secret_enc` is present, decrypt (works even with the flag off as long as the seed is set); otherwise use the plaintext column (rows created before the flag). A row that cannot be decrypted (wrong seed) fails the attempt with `{code: 'SECRET_UNREADABLE'}`, never sends an unsigned request.
   4. Rotation procedure (documented, not automated): new KEM seed and DEK, re-encrypt rows in one transaction, bump the version.
   5. Honest framing in the docs: AES-256-GCM provides the protection against a database dump; the ML-KEM layer separates the DEK custody from the DB and gives algorithm agility. The decapsulation key is in the same process, so it is not a stronger boundary than a plain env KEK.
7. **Docs.** Write `docs/POST-QUANTUM.md` (outline in "Documentation updates"). Add a short "Post-quantum branch" pointer to the branch README only, never to `main`'s README.
8. **Regression, flags OFF.** On the default compose: `npm run typecheck && npm test && npm run test:conc && npm run test:slow` green, and `tests/pq/contract-unchanged.test.ts` (golden) proves headers, ticket keys and payloads are identical to the scored build.
9. **Regression, flags ON.** `docker compose -f docker-compose.yml -f docker-compose.pq.yml up -d --build`, then the **entire** existing suite again plus `tests/pq/*`. The HMAC-only receivers in the existing tests must pass unmodified: that is the proof the contract held.
10. **Review gate** (below), fix blockers and majors, commit locally on `pq-upgrade` (`feat(pq): ...`, small commits). Push only after 19:00:01 ET, and only the branch.

## Test matrix

All rows run on the `pq-upgrade` branch. "Off" means the default compose, "on" means `docker-compose.pq.yml`.

| ID | What | Expected | Type | Test file |
|---|---|---|---|---|
| T11-01 | Probe script on node:26-alpine | every verified row reproduces (algorithms, sizes, TLS group) | spec | scripts/pq-probe.mjs |
| T11-02 | Contract golden, flags off: deliver `order.paid` | headers set equals `{content-type, content-length, user-agent, x-gatehouse-timestamp, x-gatehouse-signature, x-gatehouse-event, x-gatehouse-delivery}`; body bytes unchanged | spec | tests/pq/contract-unchanged.test.ts |
| T11-03 | Contract golden, flags off: ticket and webhook objects | ticket keys equal the scored build; no `proof`; no `X-Gatehouse-Signature-PQ` | spec | tests/pq/contract-unchanged.test.ts |
| T11-04 | HMAC header with flags on | `X-Gatehouse-Signature` identical format and value to what the same secret, ts and body produce | spec | tests/pq/contract-unchanged.test.ts |
| T11-05 | Full existing suite with flags on | `npm test`, `test:conc`, `test:slow` green unmodified | spec | npm test |
| T11-06 | `pqSign`/`pqVerify` round trip with context | verifies; wrong context fails; flipped message bit fails; flipped signature bit fails | security | src/crypto/pq.test.ts |
| T11-07 | Context longer than 255 bytes | throws; never silently truncated | edge | src/crypto/pq.test.ts |
| T11-08 | `sign` with a digest algorithm on an ML-DSA key | throws `ERR_OSSL_INVALID_DIGEST`; wrapper always passes `null` | edge | src/crypto/pq.test.ts |
| T11-09 | Seed-derived key is stable; `kid` stable across restarts | same seed gives same public key and `kid`; different seed differs | spec | src/crypto/pq.test.ts |
| T11-10 | No seed set: key generated once and persisted | restart keeps the same `kid`; two concurrent boots end with one stored seed | concurrency | tests/pq/keys.test.ts |
| T11-11 | Webhook delivery with `PQ_WEBHOOK_SIGNING=on` | both signature headers and `X-Gatehouse-Key-Id` present | spec | tests/pq/webhook-pq.test.ts |
| T11-12 | Receiver verifies ML-DSA over `ts.raw_body` with the published public key | verifies with `context 'gatehouse-webhook-v1'` | spec | tests/pq/webhook-pq.test.ts |
| T11-13 | Same signature fed to the ticket-proof verifier (cross-protocol) | fails (domain separation) | security | tests/pq/webhook-pq.test.ts |
| T11-14 | Tampered body or timestamp | PQ verify fails | security | tests/pq/webhook-pq.test.ts |
| T11-15 | Retries: PQ signature per attempt | new timestamp gives new signature; `id` identical across attempts | spec | tests/pq/webhook-pq.test.ts |
| T11-16 | PQ signing fails (key unreadable) | delivery still sent with HMAC only; error logged as `{code}`; attempt recorded normally | edge | tests/pq/webhook-pq.test.ts |
| T11-17 | Receiver that ignores the PQ headers | HMAC verification passes unchanged | spec | tests/pq/webhook-pq.test.ts |
| T11-18 | Header size | `X-Gatehouse-Signature-PQ` value is 4,412 chars plus the 10-char `ml-dsa-65=` prefix; Node receiver default 16 KB limit accepts; documented 4 KB-limit caveat | edge | tests/pq/webhook-pq.test.ts |
| T11-19 | Async signing does not block | 200 concurrent deliveries: event-loop delay p99 < 50 ms; HMAC headers present on all | edge | tests/pq/webhook-pq.test.ts |
| T11-20 | Key endpoint with flag on | `200`, `keys[0]` has `kid`, `kty AKP`, `alg ML-DSA-65`, `use sig`, `pub` decoding to 1,952 bytes; `Cache-Control` set; no auth needed | spec | tests/pq/keys.test.ts |
| T11-21 | Key endpoint with flag off | 404 `not_found` in the standard error envelope | spec | tests/pq/keys.test.ts |
| T11-22 | Key endpoint leaks nothing private | no `priv`, seed, d, or private key bytes anywhere in the body; grep the response | security | tests/pq/keys.test.ts |
| T11-23 | Key endpoint abuse | HEAD/OPTIONS/POST give the standard 404/405 envelope; 1,000 rapid GETs stay fast and 200 | security | tests/pq/keys.test.ts |
| T11-24 | Rotation: sign with old key, publish both | old signatures verify via the previous key in the set; `kid` selects the right one | edge | tests/pq/keys.test.ts |
| T11-25 | Ticket proof, flag on, buyer responses | `proof` present on order create, pay, order detail, `/me/tickets`; verifies offline with `code`, ids, public key | spec | tests/pq/ticket-proof.test.ts |
| T11-26 | Ticket proof exposure | absent from attendees list, CSV export, check-in response, every webhook payload (all five types) | security | tests/pq/ticket-proof.test.ts |
| T11-27 | Proof tamper: other code, other ticket id, other event id | verification fails | security | tests/pq/ticket-proof.test.ts |
| T11-28 | Proof does not contain or reveal the code | proof bytes and the signed string contain only `sha256(code)`; cannot be used to check-in | security | tests/pq/ticket-proof.test.ts |
| T11-29 | Ticket proof, flag off | no `proof` key anywhere | spec | tests/pq/contract-unchanged.test.ts |
| T11-30 | Void or checked-in ticket still verifies offline | documented: authenticity only; online check-in still returns 409 `ticket_void` / `already_checked_in` | edge | tests/pq/ticket-proof.test.ts |
| T11-31 | Bundle size: order with 50 tickets, proof on | response still < 1 MB limit class; latency recorded; no 500 | edge | tests/pq/ticket-proof.test.ts |
| T11-32 | Hybrid TLS to a Node HTTPS receiver (defaults) | negotiated group `X25519MLKEM768` (debug log or test hook) | spec | tests/pq/tls.test.ts |
| T11-33 | TLS to a classical-only receiver (`ecdhCurve: 'X25519'`) | delivery succeeds via fallback | edge | tests/pq/tls.test.ts |
| T11-34 | `WEBHOOK_TLS_GROUPS` set to `X25519MLKEM768:X25519` | accepted; invalid group string fails at boot with a clear message | edge | tests/pq/tls.test.ts |
| T11-35 | `WEBHOOK_TLS_GROUPS=X25519MLKEM768` (hybrid only) against a classical receiver | config is rejected or warned at boot (policy: never hybrid-only) | security | tests/pq/tls.test.ts |
| T11-36 | SSRF and allow-list behaviour unchanged by the TLS option | all step 8 SSRF rows still green on the branch | security | src/webhooks/ssrf.test.ts |
| T11-37 | Secret encryption on: create webhook | response still returns plaintext `secret` once; DB `secret` column is `enc:v1`; `secret_enc` is non-null bytes; no plaintext anywhere in the table | security | tests/pq/secretbox.test.ts |
| T11-38 | Encrypted secret signs correctly | receiver verifies HMAC with the returned secret | spec | tests/pq/secretbox.test.ts |
| T11-39 | Tamper: flip a bit in `secret_enc` or swap two webhooks' ciphertexts | decrypt fails (AAD = webhook id); attempt fails with `SECRET_UNREADABLE`; no unsigned request sent | security | tests/pq/secretbox.test.ts |
| T11-40 | Restart with the same KEM seed | secrets still open; new DEK is not created; one `app_config` row | spec | tests/pq/secretbox.test.ts |
| T11-41 | Missing or wrong KEM seed with flag on | boot fails loudly; with a wrong seed existing rows are unreadable and attempts fail safely | edge | tests/pq/secretbox.test.ts |
| T11-42 | Rows created before the flag (plaintext) | still deliver; mixed table works | edge | tests/pq/secretbox.test.ts |
| T11-43 | IV uniqueness | 10,000 seals produce 10,000 distinct IVs (random 96-bit) | security | src/crypto/pq.test.ts |
| T11-44 | Secrets and keys never in logs or responses | grep `docker compose logs app`: no seed, DEK, signature, `whsec_`; list/delete/deliveries unchanged | security | tests/pq/secretbox.test.ts |
| T11-45 | Repo has no key material | `git grep` for the seed env names with a value, base64 blobs > 40 chars in compose files: none | security | scripts/freeze-check.sh |
| T11-46 | Concurrency: 100 parallel pays with all flags on | exactly-once webhook delivery holds (W17), ledger invariants clean | concurrency | tests/pq/contract-unchanged.test.ts |
| T11-47 | Load regression with flags on | step 9 mixed run p95 still < 500 ms (PQ work is off the request path) | spec | scripts/load.ts |

## Documentation updates

`docs/POST-QUANTUM.md` (branch only), in this order: **1. Summary** (what changed, what deliberately did not, the contract-first rule). **2. Threat model** (the two tables above, with the plain statement that there is no asymmetric crypto in the app today). **3. Verified APIs** (the verification table, with node and OpenSSL versions and the date, plus the `docker run` line). **4. Features** (a to d: purpose, formats, header and endpoint examples, key management, failure behaviour, flags). **5. Receiver guide** (Node snippets for HMAC and ML-DSA verification, rotation by `kid`, replay window, dedupe by `id`). **6. Operations** (how to enable with `docker-compose.pq.yml`, seeds from the environment, rotation steps, what to monitor). **7. Limits and caveats** (QR capacity, 4.4 KB header and proxy limits, signatures are randomised, offline proof cannot show void or used state, KEM at rest adds agility not strength, certificates stay classical, Node PQ API stability to be re-checked per release, JWK `AKP` is an IETF draft shape, hybrid TLS group is a draft). **8. Standards** (FIPS 203, 204, 205, RFC 5869, the hybrid TLS and JOSE drafts, each flagged with its status when written). **9. Test matrix pointer** (T11 rows). Also add DECISIONS entries on the branch: D-Q1 additive headers behind a flag, default off; D-Q2 context strings; D-Q3 key from env seed or generated and persisted, never in the repo; D-Q4 key endpoint is a key set, not a paginated list; D-Q5 PQ failure never affects HMAC delivery; D-Q6 never pin a hybrid-only TLS group; D-Q7 proof absent from webhooks, attendees and CSV; D-Q8 `secret` column holds `enc:v1`, no schema loosening.

## Review gate

Reviewers (Sonnet, background): **Cryptographer**, **Adversary**, **Spec Lawyer**. Reports to `docs/reviews/step-11-<name>.md`. Maintainer optional.

**Cryptographer probes**
1. Algorithm choice and parameters: ML-DSA-65 (FIPS 204, security category 3), ML-KEM-768 (FIPS 203, category 3); is the choice justified in the docs? Context strings distinct per protocol, within 255 bytes.
2. Key handling: seeds only from env or generated with `randomBytes` and persisted; seed lengths (32 and 64 bytes); no seed, DEK, KEK or private key in logs, responses, repo, error messages, or crash dumps; DEK only in memory.
3. KEM envelope: HKDF salt and info strings, AAD binding (`webhook id`, `dek-v1`), random 96-bit IVs and the usage bound (number of seals per key far below 2^32), tag verification before use, constant-time comparisons where applicable, failure modes fail closed.
4. Signatures: randomised signing is acceptable; `kid` derivation; rotation overlap; verification code in the docs uses `null` algorithm and the context; no home-made primitive, no truncation of signatures or tags.
5. Fallback behaviour: PQ errors never remove the HMAC header; hybrid TLS never pinned hybrid-only; TLS certificate validation untouched.
6. Accuracy of the threat model: does every claim about Grover, Shor and harvest-now-decrypt-later hold, and is anything oversold?

**Adversary probes**
1. The new public endpoint: caching headers, size, error envelope, method handling, enumeration, request-rate abuse; does it leak anything but the public key?
2. Header injection and oversize: signature value charset, the 4.4 KB header against receivers and proxies, a hostile receiver limit causing delivery failures.
3. Flags and defaults: confirm default compose is unchanged; flipping a flag mid-run cannot break existing webhooks; encrypted and plaintext rows coexist.
4. Secrets: `docker compose logs`, API responses, `webhooks` table contents, crash behaviour on a bad seed; any new place a secret can appear.
5. SSRF and allow-list regressions: rerun the step 8 SSRF rows on the branch; confirm `ecdhCurve` changes did not alter lookup or redirect handling.
6. Ticket proof: can it be used to forge a code, enumerate tickets, or check in? Is it ever returned to a non-holder?

**Spec Lawyer probes**
1. The contract: HMAC header exactly `sha256=<hex>` over `timestamp + "." + raw_body`; header set; payload `{id, type, created_at, data}`; no ticket codes; ticket object keys; error codes; routes under `/api`; unchanged with flags off and on.
2. New surface compatibility: the key endpoint's 404 with the flag off; is a "key set" document consistent with "every list endpoint" pagination wording (it is not a list endpoint; is the DECISIONS entry convincing)?
3. Environment variables: only the three spec variables are required; new ones are optional with safe defaults.
4. The full existing suite and checklist rows are green with flags on; no behaviour change reachable by default.

**Filled spawn prompt**

```
You are the [CRYPTOGRAPHER | ADVERSARY | SPEC LAWYER] reviewer for Gatehouse step 11 (post-quantum upgrade, branch
pq-upgrade, NOT part of the scored build). Read .claude/agents/[cryptographer|adversary|spec-lawyer].md for your
method, docs/plan/step-11-post-quantum.md for what was built and your probe list, docs/POST-QUANTUM.md, and
docs/SPEC.md section "Webhooks" plus "Runtime contract". The stack runs on http://localhost:8080 from
docker-compose.yml plus docker-compose.pq.yml (flags on); you may also start the default compose on another
project name only if your probe list says so. Do not edit files under src/, migrations/ or tests/. Do not push
anything and do not touch main. Write your report to docs/reviews/step-11-[name].md using the severity table in
docs/plan/review-protocol.md, citing the standard (FIPS 203/204/205, RFC) behind each cryptographic finding.
Every finding needs a repro. Return a 5-line summary: counts per severity and the top 3 findings.
```

## Exit criteria

- [ ] On `pq-upgrade`, with flags **off**: full suites green and the golden contract test proves no spec-visible change.
- [ ] With flags **on**: the entire existing suite green unmodified, plus all T11 rows.
- [ ] HMAC header and payload byte-identical in both modes; a PQ failure demonstrably never drops it.
- [ ] No key material in the repo or logs; seeds only from env or persisted generation.
- [ ] `docs/POST-QUANTUM.md` complete with verified-API table and honest threat model.
- [ ] Cryptographer, Adversary, Spec Lawyer reports have zero open blocker or major.
- [ ] Nothing pushed before 19:00:01 ET; `main` untouched.

## Risks and fallbacks

| Risk | Mitigation / fallback |
|---|---|
| PQ API differs in another Node build | Pin the image digest on the branch only, re-run the probe in the Docker build, feature-detect at boot and disable the feature with a log line if a call throws. |
| Any regression in the existing suite with flags on | Revert that feature (delete the code, not the flag); the branch ships with fewer features rather than a risk to the contract. |
| 4.4 KB header rejected by a real receiver | Flag stays off by default; the docs state the limit; a compact alternative (send only a `kid` and a detached signature fetched by URL) is future work. |
| Time overrun | Keep (c), then (a); drop (d) first, then (b). A tested subset beats four untested features. |
| Temptation to show off in the scored build | Do not. The scored build is frozen; this step exists only after it. |
| Crypto reviewers disagree on value of (d) | Say so in the docs: it is an agility and custody feature, not a strength gain over AES-256-GCM with an env KEK. |
