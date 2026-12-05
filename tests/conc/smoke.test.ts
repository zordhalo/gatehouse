// T00-16: proves the test:conc glob runs and fanOut/histogram behave (no stack needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fanOut, histogram, type Res } from '../helpers.ts';

test('T00-16 fanOut runs all calls concurrently and histogram counts them', async () => {
  let inFlight = 0, peak = 0;
  const settled = await fanOut(50, async (i): Promise<Res> => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    const status = i < 1 ? 201 : 409;
    return { status, body: status === 201 ? {} : { error: { code: 'sold_out', message: 'm' } }, text: '', headers: new Headers() };
  });
  assert.equal(settled.length, 50);
  assert.ok(peak > 1, 'calls ran concurrently');
  const counts = histogram(settled.map((s) => (s as PromiseFulfilledResult<Res>).value));
  assert.deepEqual(counts, { '201': 1, '409:sold_out': 49 });
});
