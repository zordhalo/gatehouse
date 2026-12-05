// Step 11 rows T11-32..35: hybrid TLS for outbound webhooks (WEBHOOK_TLS_GROUPS, default unset).
// Every row needs an HTTPS receiver with a certificate, a view of the negotiated group, or an app boot with a changed
// env; none is reachable from a black-box HTTP test, so all four are recorded as skipped with a reason. Plain http
// delivery (the default) is covered by contract-unchanged and webhook-pq.
import { test } from 'node:test';

const WHY = 'needs an HTTPS receiver with a self-signed cert (no openssl in the test toolchain) and a way to read the negotiated group; ';
test('T11-32 hybrid TLS to a Node HTTPS receiver negotiates X25519MLKEM768', { skip: WHY + 'cover with scripts/pq-probe.mjs on the runtime image' }, () => {});
test('T11-33 classical-only receiver (ecdhCurve X25519): delivery succeeds via fallback', { skip: WHY + 'same probe, classical-only server' }, () => {});
test('T11-34 WEBHOOK_TLS_GROUPS=X25519MLKEM768:X25519 accepted; an invalid group fails at boot with a clear message', { skip: 'boot behaviour: needs to start the app with a changed env, which this suite may not do' }, () => {});
test('T11-35 WEBHOOK_TLS_GROUPS=X25519MLKEM768 (hybrid only) is rejected or warned at boot', { skip: 'boot behaviour: needs to start the app with a changed env, which this suite may not do' }, () => {});
