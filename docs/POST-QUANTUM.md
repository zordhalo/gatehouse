# Post-quantum upgrade (branch `pq-upgrade` only)

This file lives on the branch `pq-upgrade`. It is not part of the scored build on `main`.

> **Status: experimental, opt-in, not production-ready.** This is a working, tested, reviewed proof of concept. It is
> not a production security control. Section 1.1 lists what it would take to ship each feature, and section 7 lists the
> technical limits. Read both before turning a flag on anywhere real.

## 1. Summary

What changed:

- **(a)** An optional ML-DSA-65 signature on every webhook, plus a public key endpoint.
- **(b)** An optional offline-verifiable `proof` on buyer-facing ticket objects.
- **(c)** An optional setting for the TLS key-exchange groups used by outbound webhooks.
- **(d)** Optional ML-KEM-wrapped at-rest encryption of webhook secrets. See section 4.4 and `src/crypto/secretbox.ts`.

What did not change:

- The spec header `X-Gatehouse-Signature: sha256=<hex>` is untouched. It is HMAC-SHA256 over `timestamp + "." + raw_body`.
- Every response shape, status code, payload and retry rule is untouched.
- The default `docker-compose.yml` is untouched. Every feature is off unless its flag is on.

The contract-first rule: the PQ features are additive. If a PQ step fails, delivery falls back to the classical behaviour. The HMAC header is never dropped or delayed because of a PQ error.

### 1.1 Production readiness and known gaps

What this branch is: each feature works end to end, is off by default, fails closed on a misconfiguration, passes its
own tests, and went through a review gate with every blocker and major fixed. What it is not: something to turn on in
production as is. The table rates each feature honestly.

| Feature | Readiness | Why |
|---|---|---|
| (c) Hybrid TLS | Closest to ready | Node 26 on OpenSSL 3.5 already offers `X25519MLKEM768` by default. The flag only lets an operator pin or narrow the list. Certificates stay classical, so this protects against "record now, decrypt later", not against impersonation. |
| (a) ML-DSA webhook signatures | Pilot only | Works, but has no key rotation, keeps the key in an environment variable, and depends on receivers adopting draft formats. Details below. |
| (b) Offline ticket proofs | Demo only | Too large for a QR code and has no revocation. The design should change, see below. |
| (d) ML-KEM-wrapped webhook secrets | Do not ship this design | It adds no security boundary over a plain environment KEK and adds a boot-failure mode. A KMS envelope is the right design. |

Known gaps, by area:

1. **No key rotation (a, b).** The key endpoint publishes only the current key. After a rotation, a delivery that was
   signed before it and retried after it fails verification at the receiver, and every outstanding ticket proof stops
   verifying. Needed: publish the current and previous keys with their `kid`, keep the previous one for an overlap
   window longer than the retry schedule, and a documented rotation runbook. Not built.
2. **Key custody (a, b, d).** Both seeds come from environment variables, so anyone who can read the process
   environment can forge signatures and open webhook secrets. Needed: a KMS, HSM or secrets manager, with signing done
   inside it where the provider supports ML-DSA. Not built.
3. **Feature (d) protects nothing extra.** The ML-KEM private key lives in the same process as the data it protects,
   so an attacker who can read the database and the environment opens everything, exactly as with a symmetric KEK. It
   also adds risk: lose the KEM seed and the app refuses to boot (on purpose, so secrets are not silently stranded).
   Needed: replace it with a KMS envelope (AWS KMS, GCP KMS or Vault Transit). ML-KEM here shows crypto agility only.
4. **Ticket proofs have no practical carrier and no revocation (b).** A 3.3 KB signature does not fit a QR code with
   the ticket code, and a refunded, voided or transferred-away ticket still verifies offline. Needed: replace per-ticket
   proofs with one signed per-event manifest of `{ticket_id, sha256(code), status}` that the scanner downloads before
   doors open, re-signed on every change. Not built.
5. **Receiver ecosystem (a).** Receivers need ML-DSA verification code. The `AKP` JWK shape and the hybrid TLS group
   name are IETF drafts and may change. The 4.4 KB signature header trips proxies with a 4 KB header limit; the worker
   falls back to HMAC-only on `431`, but a proxy that drops the request or answers another status does not trigger it.
6. **Experimental runtime APIs.** Node marks its post-quantum WebCrypto algorithms as Stability 1.1 (Experimental),
   which means they can change in any release. The `node:crypto` KEM functions are typed through `as any` casts because
   `@types/node` does not cover them yet. Needed: pin the Node image digest and run `scripts/pq-probe.mjs` in CI on
   every image bump.
7. **Single-instance assumptions.** The 2,000-entry proof LRU and the boot-time DEK check assume one app process. With
   several instances the DEK row is shared through Postgres (`insert ... on conflict do nothing`, then re-read, so two
   first boots converge on one DEK), but the proof cache is per process and multi-instance boot is not tested.
8. **Untested rows.** Not exercised by automated tests: a real TLS handshake negotiating `X25519MLKEM768` against a live
   receiver, key rotation (not built), restart with flags on across a seed change (checked by hand only), a dedicated
   integration test file for feature (d), and the load test with the flags on (T11-47). The p95 numbers in the README
   are for the scored build with the flags off.
9. **Scope of the quantum threat.** Gatehouse's original cryptography is HMAC-SHA256, AES and SHA-256, which quantum
   computers only weaken by a square-root factor. The one part a quantum computer actually breaks is classical TLS key
   exchange, which (c) covers and Node already does by default. Features (a) and (b) add a new capability (public,
   offline verifiability), not a fix for a quantum weakness. Nothing on `main` was quantum-broken.

Order of work to make this production-worthy: (1) rotation with an overlap window, (2) seeds into a KMS or secrets
manager, (3) replace (d) with a KMS envelope, (4) replace (b) with a signed per-event manifest, (5) the flags-on load
test and a TLS handshake test.

## 2. Threat model

Gatehouse has no asymmetric cryptography in the scored app. It uses HMAC-SHA256, random tokens, random ticket codes, sha256 hashes and scrypt. Nothing in it can be broken by Shor's algorithm. There is nothing to migrate.

| Asset | Primitive today | Quantum effect | Verdict |
|---|---|---|---|
| Webhook signature | HMAC-SHA256, 256-bit random key | Grover halves the exponent: about 128-bit | Fine. Required by the spec. Stays as is. |
| Bearer tokens, ticket codes (192-bit), ids (128-bit) | CSPRNG output, sha256 at rest for tokens | Preimage about 2^128 with Grover. Online guessing is not sped up by Grover. | Fine |
| Cursors | HMAC-SHA256 | As for HMAC | Fine |
| Passwords | scrypt N=2^14, salted | Grover helps only a guessing search. Memory-hardness blunts it. Password entropy dominates. | Unchanged. Quantum is not the weak point. |
| Gatehouse app code | No asymmetric cryptography at all | None | Nothing to migrate |

The real exposures are in the transport and in who can verify a signature:

| Exposure | Risk | What we do |
|---|---|---|
| TLS key exchange for outbound webhook HTTPS, and for whatever terminates TLS in front of `:8080` in production | Harvest now, decrypt later: an attacker records traffic today and decrypts it when a quantum computer exists. Payloads and the one-time webhook secret in the registration response are exposed. | Outbound: Node 26 already negotiates `X25519MLKEM768` by default. Feature (c) verifies and documents it. The inbound TLS terminator is the operator's job. The compose stack serves plain HTTP. |
| TLS authentication (certificate chains, ECDSA/RSA) | Only an active attacker with a quantum computer at connection time. It is not a recording attack. | Out of our hands (CA ecosystem). Noted. |
| Webhook authenticity | HMAC is symmetric. Whoever holds the secret (the receiver, or any leak at the receiver) can forge. There is no non-repudiation. | New capability, not a quantum fix: an ML-DSA signature anyone can verify with a public key (a). |
| Long-lived ticket credentials | Forging a ticket proof matters only if a quantum computer exists before the ticket expires. Low. | Optional offline-verifiable proof (b). |
| DB dump leak of plaintext webhook secrets | A classical threat, unrelated to quantum. | AES-256-GCM envelope (d). The ML-KEM layer adds agility, not strength. |

## 3. Verified APIs

Run on the runtime image on 2026-12-05:

```sh
docker run --rm -i node:26-alpine node --input-type=module - < scripts/pq-probe.mjs
```

Output (exit code 0):

```text
ok   versions: node v26.14.0, openssl 3.5.9
ok   keygen ml-dsa-44: generated
ok   keygen ml-dsa-65: generated
ok   keygen ml-dsa-87: generated
ok   keygen ml-kem-512: generated
ok   keygen ml-kem-768: generated
ok   keygen ml-kem-1024: generated
ok   keygen slh-dsa-sha2-128s: generated
ok   keygen x25519: generated
ok   keygen ed25519: generated
ok   ml-dsa-65 sign/verify + context + tamper + digest refusal: sig 3309 B (4412 b64url chars)
ok   ml-dsa-65 seed round trip + raw-public + jwk: raw-public 1952 B, jwk kty=AKP alg=ML-DSA-65
ok   ml-kem-768 encapsulate/decapsulate + seed: ct 1088 B, shared 32 B
ok   hkdf + aes-256-gcm envelope: round trip
ok   tls default group negotiation (node client and server): DEFAULT_ECDH_CURVE=auto; X25519MLKEM768=ok, X25519MLKEM768:X25519=ok, X25519=ok
```

What the probe proves:

- The algorithms exist, and the sizes are as stated below.
- ML-DSA needs algorithm `null`. A digest algorithm is refused. A 256-byte context is refused. A wrong context fails to verify.
- A 32-byte seed gives a stable key.
- `ecdhCurve` accepts the group strings.

What the probe does not prove: that a live TLS handshake negotiates `X25519MLKEM768`. The probe only checks that the group strings are accepted. The handshake result (`getEphemeralKeyInfo()` reports `X25519MLKEM768` with Node defaults) was observed while the plan was written and has not been re-run for this document. Tests T11-32 to T11-35 are skipped in the suite.

Facts the code relies on:

| Item | Value |
|---|---|
| ML-DSA-65 signature | 3,309 bytes, 4,412 base64url characters |
| ML-DSA-65 raw public key | 1,952 bytes |
| ML-DSA-65 seed | 32 bytes (`raw-seed`) |
| ML-KEM-768 ciphertext | 1,088 bytes |
| ML-KEM-768 shared key | 32 bytes |
| ML-DSA context | at most 255 bytes |

## 4. Features

All flags default to off. `docker-compose.pq.yml` is an override that turns on `PQ_WEBHOOK_SIGNING`, `PQ_TICKET_PROOF` and `WEBHOOK_SECRET_ENCRYPTION`, and requires `GATEHOUSE_PQ_SIGNING_SEED` and `GATEHOUSE_PQ_KEM_SEED` from the host environment (compose refuses to start without them). It holds no key material.

| Flag | Effect |
|---|---|
| `PQ_WEBHOOK_SIGNING` | Feature (a): PQ headers on webhooks |
| `PQ_TICKET_PROOF` | Feature (b): `proof` on buyer-facing tickets |
| `GATEHOUSE_PQ_SIGNING_SEED` | 32 bytes, base64url. The ML-DSA seed. Optional. |
| `WEBHOOK_TLS_GROUPS` | Feature (c): outbound TLS groups |

Flag values are `on`, `true` or `1` for on, and empty, `off`, `false` or `0` for off. Anything else fails at boot.

### 4.0 Key management (`src/crypto/pq.ts`)

- One ML-DSA-65 key signs both webhooks and ticket proofs. `initPq` runs once at boot and creates the signer only if a PQ flag is on.
- The seed comes from `GATEHOUSE_PQ_SIGNING_SEED` (exactly 32 bytes, strict base64url) and nowhere else: with a signing flag on and no seed, boot fails. It is never stored in the database, so a database dump cannot be used to forge signatures or ticket proofs (review gate C2).
- The keypair is derived from the seed with `createPrivateKey({key: seed, format: 'raw-seed', asymmetricKeyType: 'ml-dsa-65'})`.
- `kid` is `base64url(first 16 bytes of sha256(raw public key))`. It is derived, stable and not secret.
- Domain separation: webhooks sign with context `gatehouse-webhook-v1`. Tickets sign with context `gatehouse-ticket-v1`. A webhook signature never verifies as a ticket proof, and the reverse.
- Signing uses the callback form of `crypto.sign`, so it runs on the libuv threadpool and not on the event loop.
- No key is committed. Seeds, private keys and signatures are not logged. Log lines carry only `kid` and an error code.

### 4.1 (a) ML-DSA-65 webhook signature and key endpoint

Signed input: the bytes of `${timestamp}.${raw_body}`. This is exactly the HMAC input.

With `PQ_WEBHOOK_SIGNING=on`, a delivery gets two extra headers:

```text
X-Gatehouse-Signature-PQ: ml-dsa-65=<base64url signature>
X-Gatehouse-Key-Id: <kid>
X-Gatehouse-Webhook-Id: <webhook id>
```

The ML-DSA signature covers `webhook_id + "." + timestamp + "." + raw_body`. Binding the webhook id means a delivery
captured at one receiver cannot be replayed to another receiver that checks only the PQ signature (one global key signs
for every subscriber; review gate C1). The HMAC input is unchanged: `timestamp + "." + raw_body`, per subscriber secret.
A receiver should also check that `X-Gatehouse-Webhook-Id` is its own subscription.

Header size: if a receiver answers `431` (headers too large, e.g. a 4 KB per-header limit), the worker retries the same
attempt once with the classical headers only, so such a receiver still gets every event (review gate A1).

`X-Gatehouse-Timestamp`, `X-Gatehouse-Signature`, `X-Gatehouse-Event`, `X-Gatehouse-Delivery`, the body bytes and the retry behaviour are untouched. A new timestamp and a new signature are made on each attempt.

Failure behaviour: if signing throws, the worker logs `pq signing failed; sending HMAC only` with `{kid, errCode}` and sends the delivery with the classical headers only.

Key endpoint, no auth:

```text
GET /api/.well-known/gatehouse-webhook-keys
200
Cache-Control: public, max-age=300
{"keys":[{"kid":"...","kty":"AKP","alg":"ML-DSA-65","use":"sig","pub":"<base64url raw public key>"}]}
```

- It is a key-set document, not a paginated list.
- With every PQ flag off it answers 404 `not_found` in the standard error envelope.
- The current build publishes only the current key. See section 6 for rotation.

### 4.2 (b) Offline ticket proof

With `PQ_TICKET_PROOF=on`, buyer-facing ticket objects get a `proof` field. It appears in:

- the order detail response, when the caller is the buyer,
- `GET /api/me/tickets`,
- `GET /api/tickets/:id` (holder only).

Not in the order create or pay responses: those bodies are stored verbatim for idempotency replays, and 3.3 KB per ticket
would let a single large free order inflate memory and storage (review gate A2). Proofs are cached in a 2,000-entry LRU,
and a signing failure returns the ticket without a proof instead of failing the request (review gate C4).

It never appears in attendee lists, CSV exports, check-in responses or webhook payloads.

Format: `proof = base64url(ML-DSA-65 signature)` over this string, with context `gatehouse-ticket-v1`:

```text
gatehouse-ticket-v1|<ticket_id>|<event_id>|<sha256_hex(code)>
```

The signature binds the ticket to its code without containing the code. A scanner that has `code`, `ticket_id`, `event_id`, `proof` and the public key can verify authenticity with no database. Proofs are cached per ticket id and code in memory (capped at 50,000 entries). Nothing new is stored.

A ticket with no `code` in the response gets no proof.

The proof proves that Gatehouse issued the code. It cannot show that the ticket is unused or not void. See section 7.

### 4.3 (c) Hybrid TLS for outbound webhooks

Node 26 prefers the hybrid group `X25519MLKEM768` by default and falls back to classical groups. So with nothing set, outbound HTTPS webhooks already use hybrid key exchange when the receiver supports it.

`WEBHOOK_TLS_GROUPS` is passed to `https.request` as `ecdhCurve`. It is unset by default. The only recommended value is:

```text
WEBHOOK_TLS_GROUPS=X25519MLKEM768:X25519
```

Rules, checked at boot in `src/config.ts`:

- The value must be accepted by `tls.createSecureContext`. Otherwise boot fails with `Invalid WEBHOOK_TLS_GROUPS`.
- The list must contain at least one non-MLKEM group. A hybrid-only value such as `X25519MLKEM768` is refused with `WEBHOOK_TLS_GROUPS must include a classical fallback group`. Pinning the hybrid group alone against a classical-only receiver fails the handshake (alert 40), and every delivery would fail.

This is transport only. It does not touch the HMAC or PQ headers. The option applies to `https` URLs only.

### 4.4 (d) ML-KEM-wrapped DEK for webhook secrets

As built in `src/crypto/secretbox.ts` (unit tests `src/crypto/secretbox.test.ts`, migration `011_pq_secretbox.sql`).

- **Flags and keys.** `WEBHOOK_SECRET_ENCRYPTION=on` turns sealing on for new webhooks. The ML-KEM-768 seed
  `GATEHOUSE_PQ_KEM_SEED` (64 bytes, base64url) comes from the environment only: `docker-compose.pq.yml` reads it with
  compose's required-variable syntax, so the stack does not start without it, and the app also refuses to boot with the
  flag on and no seed, or with a seed of the wrong length.
- **Envelope (first boot with the flag on).** Generate a 256-bit DEK; `crypto.encapsulate(kemPublicKey)` gives a 32-byte
  shared key and a 1,088-byte ciphertext; `KEK = HKDF-SHA256(sharedKey, salt = empty, info = 'gatehouse-secret-kek-v1', 32)`
  (RFC 5869); wrap the DEK with AES-256-GCM (random 96-bit IV, AAD `dek-v1`). The `app_config` row `pq_dek_v1` stores
  `kem_ct (1,088) || iv (12) || tag (16) || wrapped_dek (32)`; the key name carries the version. It is written with
  insert-if-absent, so two concurrent first boots end with one row and both unwrap it.
- **Every boot.** `crypto.decapsulate(kemPrivateKey, kem_ct)` once, unwrap the DEK (the GCM tag is checked before the
  DEK is used), keep it in memory only. A wrong seed cannot unwrap the row and stops the boot with a clear message.
- **Each secret.** AES-256-GCM with the DEK, a random 96-bit IV and AAD = the webhook id, stored in `webhooks.secret_enc`
  as `iv || tag || ct` with `secret_key_version = 1`. The webhook id is generated in the app before the insert so it can
  serve as AAD: a ciphertext copied to another webhook row fails to decrypt. The NOT NULL `secret` column holds the
  literal `enc:v1`: no schema loosening, no plaintext in the table. The create route still returns the plaintext secret once.
- **Reading.** If `secret_enc` is present it is decrypted per delivery; otherwise the plaintext column is used (rows
  created before the flag), so a mixed table works. A row that cannot be decrypted (tampered, swapped, wrong key) fails
  that attempt with code `SECRET_UNREADABLE`: no request is sent, so an unsigned or wrongly signed delivery never goes out.
- **Evidence.** Unit tests cover the round trip, a flipped tag byte, ciphertexts swapped between two webhooks, a wrong
  key, and 10,000 seals with 10,000 distinct IVs. With encryption on, the webhook delivery suites passed (65 tests) with
  receivers verifying the HMAC using the secret returned at creation; every row created in that run held `enc:v1` and
  sealed bytes, and the app log contained no `whsec_` string.
- **Rotation (manual, not automated).** New KEM seed and DEK, re-seal every row in one transaction, bump the version.

Honest framing: AES-256-GCM is what protects a database dump. The ML-KEM layer separates DEK custody from the database
and gives algorithm agility. The decapsulation key lives in the same process, so this is not a stronger boundary than a
plain environment KEK.

## 5. Receiver guide

Verify the HMAC first. It is the contract. Treat the PQ signature as an extra check. A receiver that ignores the PQ headers works unchanged.

### 5.1 HMAC (always)

```js
import crypto from 'node:crypto';

// raw = the exact request body bytes, before any JSON parsing
function verifyHmac(secret, headers, raw) {
  const ts = headers['x-gatehouse-timestamp'];
  const want = 'sha256=' + crypto.createHmac('sha256', secret).update(ts + '.' + raw).digest('hex');
  const got = headers['x-gatehouse-signature'] ?? '';
  return got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}
```

### 5.2 ML-DSA-65 (optional)

```js
import crypto from 'node:crypto';

const CTX = Buffer.from('gatehouse-webhook-v1');
const MY_WEBHOOK_ID = 'wh_...'; // the id returned when you registered this webhook
let keys = new Map(); // kid -> KeyObject, refilled from the key endpoint

async function loadKeys(base) {
  const { keys: list } = await (await fetch(`${base}/api/.well-known/gatehouse-webhook-keys`)).json();
  keys = new Map(list.map((k) => [k.kid, crypto.createPublicKey({
    key: Buffer.from(k.pub, 'base64url'), format: 'raw-public', asymmetricKeyType: 'ml-dsa-65',
  })]));
}

function verifyPq(headers, raw) {
  const header = headers['x-gatehouse-signature-pq'];
  const key = keys.get(headers['x-gatehouse-key-id']);
  if (!header?.startsWith('ml-dsa-65=') || !key) return false; // unknown kid: refetch keys once, then retry
  const sig = Buffer.from(header.slice('ml-dsa-65='.length), 'base64url');
  if (headers['x-gatehouse-webhook-id'] !== MY_WEBHOOK_ID) return false; // the signature is bound to one subscription
  const data = Buffer.from(headers['x-gatehouse-webhook-id'] + '.' + headers['x-gatehouse-timestamp'] + '.' + raw);
  return crypto.verify(null, data, { key, context: CTX }, sig);
}
```

Notes:

- Pass `null` as the algorithm. ML-DSA does not take a digest.
- The context must match exactly. A wrong context fails.
- Choose the key by `X-Gatehouse-Key-Id`. If the `kid` is unknown, refetch the key set once.
- Cache the key set. The endpoint sends `Cache-Control: public, max-age=300`.

### 5.3 Ticket proof (optional)

```js
import crypto from 'node:crypto';

const TCTX = Buffer.from('gatehouse-ticket-v1');

// ticket = { id, event_id, code, proof }, pubKeyForKid = KeyObject from the key endpoint
function verifyTicketProof(ticket, publicKey) {
  const codeHash = crypto.createHash('sha256').update(ticket.code).digest('hex');
  const data = Buffer.from(`gatehouse-ticket-v1|${ticket.id}|${ticket.event_id}|${codeHash}`);
  return crypto.verify(null, data, { key: publicKey, context: TCTX }, Buffer.from(ticket.proof, 'base64url'));
}
```

The proof carries no `kid`. Try each key in the published set.

### 5.4 Replay window and dedupe

- Reject a request whose `X-Gatehouse-Timestamp` is more than a few minutes away from your clock. The spec sets no window. Five minutes is a common choice. Choose and document your own.
- Each retry has a new timestamp and a new signature. The body `id` is the event id. It is identical on every attempt. Dedupe on it.
- `X-Gatehouse-Delivery` identifies the delivery row, not the event.

## 6. Operations

Enable the features:

```sh
docker compose -f docker-compose.yml -f docker-compose.pq.yml up -d --build
```

Key handling:

- `GATEHOUSE_PQ_SIGNING_SEED` and `GATEHOUSE_PQ_KEM_SEED` live in the deployment's secret store, never in the repo or the database. Losing the KEM seed makes encrypted webhook secrets unreadable: with sealed rows present and no seed, boot fails on purpose (review gate C3).
- To pin the key from the environment, set `GATEHOUSE_PQ_SIGNING_SEED` to 32 random bytes, base64url encoded (for example `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`). A seed of any other length stops boot.
- Set secrets in the environment or a secret store. Never in the repo.

Rotation:

- The current build publishes one key. To rotate, change the seed. Receivers that cache the old key for up to 300 seconds, and deliveries that retry across the change, will see a new `kid` they do not know. They must refetch the key set.
- Publishing the previous key alongside the new one is not implemented. The rotation test T11-24 is skipped. Treat overlapping rotation as future work.

What to monitor:

- Log lines `pq signing failed; sending HMAC only`. They mean deliveries are going out without the PQ headers.
- Receiver 4xx or 431 responses after you enable (a). See the header limit in section 7.
- Webhook delivery failure rate after changing `WEBHOOK_TLS_GROUPS`.

## 7. Limits and caveats

- **Header size.** `X-Gatehouse-Signature-PQ` is 4,412 base64url characters plus the 10-character prefix `ml-dsa-65=`, about 4.4 KB for one header. A receiver or proxy with a 4 KB per-header limit rejects the request. Node's default limit is 16 KB for all headers and accepts it. This is why the flag is off by default.
- **QR capacity.** A 3.3 KB signature does not fit a QR code together with the ticket code (QR capacity is about 2.9 KB). The ticket proof suits NFC, wallet passes and app deep links. A QR-friendly variant would be one signed per-event manifest of `{ticket_id, sha256(code)}`. That is future work and is not built.
- **Randomised signatures.** ML-DSA signatures as implemented here are randomised. Signing the same message twice gives different signatures. Do not compare signatures for equality or use them as ids. Dedupe on the event `id`.
- **Offline proof shows authenticity only.** A void or already checked-in ticket still verifies offline. Check-in stays an online check that returns 409 `ticket_void` or `already_checked_in`.
- **Certificates stay classical.** Feature (c) protects the key exchange. TLS authentication still uses ECDSA or RSA certificates.
- **KEM at rest adds agility, not strength.** See section 4.4.
- **Node PQ API stability.** These `node:crypto` APIs are recent. Re-run `scripts/pq-probe.mjs` on every Node or image change. The code passes some options through `as any` casts, because the types do not cover them yet.
- **Drafts.** The JWK `AKP` key type and the hybrid TLS group are IETF drafts, not final standards. The key endpoint uses the `AKP` shape as a convention. It may change.
- **Not covered.** The compose stack serves plain HTTP on `:8080`. Inbound TLS and its key exchange belong to the operator's terminator.

## 8. Standards

| Standard | Use here | Status |
|---|---|---|
| FIPS 203 (ML-KEM) | Feature (d) | Final, August 2024 |
| FIPS 204 (ML-DSA) | Features (a) and (b), ML-DSA-65 | Final, August 2024 |
| FIPS 205 (SLH-DSA) | Considered only. Signatures too large (7,856 B for `slh-dsa-sha2-128s`). Not used. | Final, August 2024 |
| RFC 5869 (HKDF) | Key derivation in feature (d) | Published RFC |
| Hybrid key agreement for TLS 1.3 (`X25519MLKEM768`) | Feature (c) | IETF draft. No RFC number is cited here. |
| JOSE and COSE algorithm key pairs (`kty: AKP`) | Shape of the key endpoint | IETF draft. No RFC number is cited here. |

## 9. Test matrix

The T11 rows are defined in `docs/plan/step-11-post-quantum.md`. Where they live:

| Rows | File |
|---|---|
| T11-06 to T11-09, plus the ticket proof input binding check | `src/crypto/pq.test.ts` |
| T11-10, T11-20 to T11-24 | `tests/pq/keys.test.ts` |
| T11-11 to T11-19 | `tests/pq/webhook-pq.test.ts` |
| T11-25 to T11-28, T11-30, T11-31 | `tests/pq/ticket-proof.test.ts` |
| T11-02 to T11-04, T11-29, T11-46 | `tests/pq/contract-unchanged.test.ts` |
| T11-32 to T11-35 | `tests/pq/tls.test.ts` |
| T11-01 | `scripts/pq-probe.mjs` |

Skipped in the suite as written: T11-16 (needs an unreadable key inside the container), T11-24 (rotation), T11-32 to T11-35 (TLS and boot behaviour). Feature (d) is covered by the unit tests in `src/crypto/secretbox.test.ts` (round trip, marker without bytes, tamper, cross-row swap, wrong key, IV uniqueness) and by running the webhook delivery suites with encryption on; the end-to-end boot-failure rows (T11-41) were checked by hand (a wrong seed refused to boot, see the review log).
