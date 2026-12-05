// Event cancellation. Step 05 extends this in the same transaction (void tickets, refunds +
// ledger, cancel pending orders, clear waitlist, outbox webhooks) so no route code changes.
import type { Tx } from '../db.ts';

export async function cancelEvent(tx: Tx, event: any) {
  const [r] = await tx`update events set status = 'cancelled', cancelled_at = clock_timestamp(), updated_at = clock_timestamp()
    where id = ${event.id} returning *`;
  return r!;
}
