// Addendum A gate (adversary #2, D89b): an owner-created webhook must stop receiving the org's events once its creator
// is demoted to staff (no lead role) or removed from the org. Checked through the outbox, so it runs on the main stack.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api, buyTicket, expectStatus, payOrder, psql, publishedEvent, register, setupTenant, uniq } from './helpers.ts';

const rowsFor = (webhookId: string) => Number(psql(`select count(*) from webhook_deliveries where webhook_id = '${webhookId}'`));

test('D89b demoted or removed owner: their webhook stops receiving events; a current owner hook keeps receiving', async () => {
  const t = await setupTenant({ secondOwner: true });
  const second = t.owner2!;
  const mk = async (token: string) => {
    const r = await api('POST', `/orgs/${t.org.id}/webhooks`, { token, body: { url: `https://hooks.slack.com/services/${uniq()}`, events: ['order.paid'] } });
    expectStatus(r, 201);
    return r.body.webhook.id as string;
  };
  const mine = await mk(t.owner.token), theirs = await mk(second.token);
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 500 });
  const pay = async () => {
    const b = await register();
    const o = await buyTicket(b.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }]);
    expectStatus(await payOrder(b.token, o.body.order.id), 200);
  };
  await pay();
  assert.deepEqual([rowsFor(mine), rowsFor(theirs)], [1, 1], 'both owners receive while they are owners');
  expectStatus(await api('PATCH', `/orgs/${t.org.id}/members/${second.user.id}`, { token: t.owner.token, body: { role: 'staff' } }), 200);
  await pay();
  assert.deepEqual([rowsFor(mine), rowsFor(theirs)], [2, 1], 'the demoted owner\'s hook receives nothing new');
  expectStatus(await api('DELETE', `/orgs/${t.org.id}/members/${second.user.id}`, { token: t.owner.token }), 204);
  await pay();
  assert.deepEqual([rowsFor(mine), rowsFor(theirs)], [3, 1], 'nor after removal from the org');
});
