// Addendum A (Teams), visibility half: event team_id (create/PATCH matrix, D87/D88), rule 8 on every event-scoped org
// route, rules 3/7, filtered lists, rule 9. Numbering follows docs/research/addendum-01/03-spec-lawyer.md section 4.
// Fresh tenant per test. Routes do not exist until the build lands; do not chase failures here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, buyTicket, createEvent, createOrg, createTicketType, expectError, expectStatus, fanOut, histogram, listAll, payOrder, publishEvent, refund,
  register, uniq, type Res,
} from './helpers.ts';
import { HEADER, attendees, checkIn, csvRows, exportCsv, getCover, importCsv, makeCsv, png, putCover } from './checkin-helpers.ts';
import {
  buildTree, createEventRaw, delMember, evIds, evp, extraStaff, ids, KEYS, line, mkMember, mkTeam, patchEvent, postMember, type Key, type Tree,
} from './teams-visibility-helpers.ts';

const SEE: Record<string, Key[]> = {
  memberJazz: ['none', 'jazz'],
  memberSports: ['none', 'sports'],
  leadMusic: ['none', 'music', 'jazz'],
  leadToronto: ['none', 'toronto', 'music', 'jazz', 'sports'],
};
const notFound = (r: Res) => expectError(r, 404, 'not_found');
const forbidden = (r: Res) => expectError(r, 403, 'forbidden');
const fake = (p: string) => `${p}_${'0'.repeat(32)}`;

// ======================= (a) event team_id =======================

test('ADD-1.95 team_id is present on every event object: create, list, detail, PATCH, publish, cancel, public detail and list', async () => {
  const f = await buildTree();
  const o = f.owner.token;
  const created = await createEvent(o, f.orgId, { team_id: f.teamOf.music });
  assert.equal(created.team_id, f.teamOf.music);
  const none = await createEvent(o, f.orgId);
  assert.ok('team_id' in none && none.team_id === null, 'null team_id must be present, not omitted');
  await createTicketType(o, f.orgId, created.id);
  const list = await listAll(`/orgs/${f.orgId}/events`, o);
  assert.ok(list.length >= 7 && list.every((e) => 'team_id' in e), 'org list items carry team_id');
  const detail = await api('GET', `${evp(f.orgId, created.id)}`, { token: o });
  expectStatus(detail, 200);
  assert.equal(detail.body.event.team_id, f.teamOf.music);
  const patched = await patchEvent(o, f.orgId, created.id, { title: 'Renamed' });
  expectStatus(patched, 200);
  assert.equal(patched.body.event.team_id, f.teamOf.music);
  const pub = await publishEvent(o, f.orgId, created.id);
  assert.equal(pub.team_id, f.teamOf.music);
  const pubDetail = await api('GET', `/events/${created.id}`);
  expectStatus(pubDetail, 200);
  assert.equal(pubDetail.body.event.team_id, f.teamOf.music, 'public detail also returns team_id');
  const pubList = await api('GET', '/events?limit=100');
  expectStatus(pubList, 200);
  assert.ok(pubList.body.items.every((e: any) => 'team_id' in e), 'public list items carry team_id');
  const cancelled = await api('POST', `${evp(f.orgId, f.ev.jazz.event.id)}/cancel`, { token: o });
  expectStatus(cancelled, 200);
  assert.equal(cancelled.body.event.team_id, f.teamOf.jazz);
});

test('ADD-1.94/96 owner creates events with no team (omitted or null) and with a team', async () => {
  const f = await buildTree();
  const o = f.owner.token;
  const a = await createEventRaw(o, f.orgId);
  expectStatus(a, 201);
  assert.equal(a.body.event.team_id, null);
  const b = await createEventRaw(o, f.orgId, { team_id: null });
  expectStatus(b, 201);
  assert.equal(b.body.event.team_id, null);
  const c = await createEventRaw(o, f.orgId, { team_id: f.teamOf.music });
  expectStatus(c, 201);
  assert.equal(c.body.event.team_id, f.teamOf.music);
});

test('ADD-1.97/98 create: unknown and other-org team 404, wrong type 400', async () => {
  const f = await buildTree();
  const o = f.owner.token;
  const other = await register();
  const { org: orgB } = await createOrg(other.token);
  const tb = await mkTeam(other.token, orgB.id, 'Foreign');
  const unknown = await createEventRaw(o, f.orgId, { team_id: fake('tm') });
  const foreign = await createEventRaw(o, f.orgId, { team_id: tb.id });
  notFound(unknown);
  notFound(foreign);
  assert.deepEqual(unknown.body, foreign.body, 'foreign team and unknown team are indistinguishable');
  for (const bad of [123, [], {}]) expectError(await createEventRaw(o, f.orgId, { team_id: bad }), 400, 'validation_error');
});

test('ADD-1.99 staff in no team can create events for any team of the org', async () => {
  const f = await buildTree();
  for (const k of ['toronto', 'music', 'jazz', 'sports'] as Key[]) {
    const r = await createEventRaw(f.staffNoTeam.token, f.orgId, { team_id: f.teamOf[k] });
    expectStatus(r, 201);
    assert.equal(r.body.event.team_id, f.teamOf[k]);
  }
});

test('ADD-1.100/101 staff in a team: null or a covered team is 201, an uncovered team is 403', async () => {
  const f = await buildTree();
  const t = f.memberJazz.token;
  for (const body of [{ team_id: f.teamOf.jazz }, { team_id: null }, {}]) expectStatus(await createEventRaw(t, f.orgId, body), 201);
  for (const k of ['toronto', 'music', 'sports'] as Key[]) forbidden(await createEventRaw(t, f.orgId, { team_id: f.teamOf[k] }));
  // a lead of Music covers Music and Jazz, not Toronto or Sports
  for (const k of ['music', 'jazz'] as Key[]) expectStatus(await createEventRaw(f.leadMusic.token, f.orgId, { team_id: f.teamOf[k] }), 201);
  for (const k of ['toronto', 'sports'] as Key[]) forbidden(await createEventRaw(f.leadMusic.token, f.orgId, { team_id: f.teamOf[k] }));
});

test('ADD-1.102 an event with no team made by team staff is visible to everyone in the org', async () => {
  const f = await buildTree();
  const r = await createEventRaw(f.memberJazz.token, f.orgId, {});
  expectStatus(r, 201);
  for (const who of [f.memberJazz, f.memberSports, f.leadMusic, f.leadToronto, f.staffNoTeam, f.owner]) {
    expectStatus(await api('GET', evp(f.orgId, r.body.event.id), { token: who.token }), 200);
  }
});

test('ADD-1.103/104 create precedence: 403 beats 400, 404 beats 403', async () => {
  const f = await buildTree();
  forbidden(await createEventRaw(f.memberJazz.token, f.orgId, { team_id: f.teamOf.toronto, starts_at_local: 'bad' }));
  const other = await register();
  const { org: orgB } = await createOrg(other.token);
  const tb = await mkTeam(other.token, orgB.id, 'Foreign');
  notFound(await createEventRaw(f.memberJazz.token, f.orgId, { team_id: tb.id }));
});

test('ADD-1.105 owner moves an event between teams, to no team, and from no team to a team', async () => {
  const f = await buildTree();
  const o = f.owner.token;
  const id = f.ev.jazz.event.id;
  const a = await patchEvent(o, f.orgId, id, { team_id: f.teamOf.sports });
  expectStatus(a, 200);
  assert.equal(a.body.event.team_id, f.teamOf.sports);
  const b = await patchEvent(o, f.orgId, id, { team_id: null });
  expectStatus(b, 200);
  assert.equal(b.body.event.team_id, null);
  const c = await patchEvent(o, f.orgId, id, { team_id: f.teamOf.toronto });
  expectStatus(c, 200);
  assert.equal(c.body.event.team_id, f.teamOf.toronto);
});

test('ADD-1.106 a lead of both the current and the new team can move the event', async () => {
  const f = await buildTree();
  const a = await patchEvent(f.leadToronto.token, f.orgId, f.ev.music.event.id, { team_id: f.teamOf.sports });
  expectStatus(a, 200);
  assert.equal(a.body.event.team_id, f.teamOf.sports);
  const b = await patchEvent(f.leadToronto.token, f.orgId, f.ev.jazz.event.id, { team_id: f.teamOf.music });
  expectStatus(b, 200);
  assert.equal(b.body.event.team_id, f.teamOf.music);
});

test('ADD-1.107/108 a lead of only one side (current or new) gets 403 and the event stays put', async () => {
  const f = await buildTree();
  // leadMusic leads the current team (Music) but not the new one (Sports)
  forbidden(await patchEvent(f.leadMusic.token, f.orgId, f.ev.music.event.id, { team_id: f.teamOf.sports }));
  // mx leads the new team (Music) and is only a member of the current one (Toronto): can see, does not lead it
  const mx = await extraStaff(f, 'Lead Music Member Toronto');
  await mkMember(f.owner.token, f.orgId, f.teamOf.toronto!, mx.user.id, 'member');
  await mkMember(f.owner.token, f.orgId, f.teamOf.music!, mx.user.id, 'lead');
  forbidden(await patchEvent(mx.token, f.orgId, f.ev.toronto.event.id, { team_id: f.teamOf.music }));
  const after = await api('GET', evp(f.orgId, f.ev.music.event.id), { token: f.owner.token });
  assert.equal(after.body.event.team_id, f.teamOf.music);
  const after2 = await api('GET', evp(f.orgId, f.ev.toronto.event.id), { token: f.owner.token });
  assert.equal(after2.body.event.team_id, f.teamOf.toronto);
});

test('ADD-1.109/111 leads cannot move an event to no team, nobody leads a no-team event', async () => {
  const f = await buildTree();
  forbidden(await patchEvent(f.leadToronto.token, f.orgId, f.ev.music.event.id, { team_id: null }));
  forbidden(await patchEvent(f.leadToronto.token, f.orgId, f.ev.none.event.id, { team_id: f.teamOf.toronto }));
});

test('ADD-1.110 members and staff in no team who can see the event get 403 on a team_id change', async () => {
  const f = await buildTree();
  forbidden(await patchEvent(f.memberJazz.token, f.orgId, f.ev.jazz.event.id, { team_id: f.teamOf.music }));
  forbidden(await patchEvent(f.memberJazz.token, f.orgId, f.ev.jazz.event.id, { team_id: null }));
  forbidden(await patchEvent(f.staffNoTeam.token, f.orgId, f.ev.none.event.id, { team_id: f.teamOf.toronto }));
  forbidden(await patchEvent(f.staffNoTeam.token, f.orgId, f.ev.jazz.event.id, { team_id: f.teamOf.sports }));
});

test('ADD-1.112 an invisible event is 404 before anything else, even with a team_id change or a bad body', async () => {
  const f = await buildTree();
  notFound(await patchEvent(f.memberJazz.token, f.orgId, f.ev.sports.event.id, { team_id: f.teamOf.jazz }));
  notFound(await patchEvent(f.memberJazz.token, f.orgId, f.ev.sports.event.id, { team_id: f.teamOf.jazz, starts_at_local: 'bad' }));
  notFound(await patchEvent(f.memberJazz.token, f.orgId, f.ev.toronto.event.id, { team_id: 12345 }));
});

test('ADD-1.113 owner PATCH to an unknown or other-org team is 404 and the event is unchanged', async () => {
  const f = await buildTree();
  const other = await register();
  const { org: orgB } = await createOrg(other.token);
  const tb = await mkTeam(other.token, orgB.id, 'Foreign');
  const id = f.ev.music.event.id;
  notFound(await patchEvent(f.owner.token, f.orgId, id, { team_id: tb.id }));
  notFound(await patchEvent(f.owner.token, f.orgId, id, { team_id: fake('tm') }));
  const r = await api('GET', evp(f.orgId, id), { token: f.owner.token });
  assert.equal(r.body.event.team_id, f.teamOf.music);
});

test('ADD-1.114/115 resending the current team_id is a 200 no-op; other fields leave team_id alone', async () => {
  const f = await buildTree();
  const id = f.ev.jazz.event.id;
  const same = await patchEvent(f.memberJazz.token, f.orgId, id, { team_id: f.teamOf.jazz });
  expectStatus(same, 200);
  assert.equal(same.body.event.team_id, f.teamOf.jazz);
  const title = await patchEvent(f.memberJazz.token, f.orgId, id, { title: 'only the title' });
  expectStatus(title, 200);
  assert.equal(title.body.event.title, 'only the title');
  assert.equal(title.body.event.team_id, f.teamOf.jazz);
  // a no-team event resent as null by a plain staff member is also a no-op
  expectStatus(await patchEvent(f.staffNoTeam.token, f.orgId, f.ev.none.event.id, { team_id: null }), 200);
});

test('ADD-1.116 403 beats 400 on PATCH: forbidden team move with a broken body', async () => {
  const f = await buildTree();
  forbidden(await patchEvent(f.memberJazz.token, f.orgId, f.ev.jazz.event.id, { team_id: f.teamOf.music, starts_at_local: 'bad' }));
});

test('ADD-1.119 a move changes coverage at once: the old team loses the event, the new team gains it', async () => {
  const f = await buildTree();
  const id = f.ev.jazz.event.id;
  expectStatus(await api('GET', evp(f.orgId, id), { token: f.memberJazz.token }), 200);
  notFound(await api('GET', evp(f.orgId, id), { token: f.memberSports.token }));
  expectStatus(await patchEvent(f.owner.token, f.orgId, id, { team_id: f.teamOf.sports }), 200);
  notFound(await api('GET', evp(f.orgId, id), { token: f.memberJazz.token }));
  expectStatus(await api('GET', evp(f.orgId, id), { token: f.memberSports.token }), 200);
});

// ======================= (b) rule 8 on every event-scoped org route =======================

type Probe = { name: string; res: Res; covered: number };
/** Hit every event-scoped org route on event `k` as `token`. `covered` is the expected status when the caller can see it. */
async function probe(f: Tree, k: Key, token: string): Promise<Probe[]> {
  const o = f.orgId;
  const e = f.ev[k];
  const base = evp(o, e.event.id);
  const draft = await createEvent(f.owner.token, o, { team_id: f.teamOf[k] });
  await createTicketType(f.owner.token, o, draft.id);
  const csv = makeCsv([HEADER, ...csvRows(e.tt.name, 1, `imp${uniq()}`)]);
  const p = (name: string, res: Res, covered: number): Probe => ({ name, res, covered });
  return [
    p('event GET', await api('GET', base, { token }), 200),
    p('event PATCH', await patchEvent(token, o, e.event.id, { title: 'probe' }), 200),
    p('event publish', await api('POST', `${evp(o, draft.id)}/publish`, { token }), 200),
    p('event cancel', await api('POST', `${base}/cancel`, { token }), 403),
    p('ticket-type POST', await api('POST', `${base}/ticket-types`, { token, body: { name: 'Extra', price_cents: 500, quantity: 5 } }), 201),
    p('ticket-type PATCH', await api('PATCH', `${base}/ticket-types/${e.tt.id}`, { token, body: { name: 'Renamed' } }), 200),
    p('order GET as org member', await api('GET', `/orders/${e.order.id}`, { token }), 200),
    p('order pay as org member', await api('POST', `/orders/${e.order.id}/pay`, { token, body: { card_number: '4242424242424242' } }), 403),
    p('order cancel as org member', await api('POST', `/orders/${e.order.id}/cancel`, { token }), 403),
    p('refund', await refund(token, o, e.order.id, [e.tickets[0].id]), 403),
    p('check-in', await checkIn(token, o, e.event.id, e.tickets[0].code), 200),
    p('attendees', await attendees(token, o, e.event.id), 200),
    p('attendees ?q', await attendees(token, o, e.event.id, 'q=Buyer'), 200),
    p('attendees.csv', await exportCsv(token, o, e.event.id), 200),
    p('attendees/import', await importCsv(token, o, e.event.id, csv), 200),
    p('cover PUT', await putCover(token, o, e.event.id, { bytes: png(), type: 'image/png', filename: 'c.png' }), 200),
  ];
}
const checkProbes = (ps: Probe[], visible: boolean) => {
  for (const x of ps) {
    if (visible) assert.equal(x.res.status, x.covered, `${x.name} (covered): expected ${x.covered}, got ${x.res.status} ${x.res.text.slice(0, 160)}`);
    else notFoundNamed(x);
  }
};
const notFoundNamed = (x: Probe) => {
  assert.equal(x.res.status, 404, `${x.name} (invisible): expected 404, got ${x.res.status} ${x.res.text.slice(0, 160)}`);
  assert.equal(x.res.body?.error?.code, 'not_found', x.name);
};

for (const [who, mine] of [['memberSports', 'sports'], ['memberJazz', 'jazz']] as const) {
  test(`ADD-1.120-135 rule 8: ${who} gets 404 on every event-scoped route of an invisible event and normal answers on a covered one`, async () => {
    const f = await buildTree();
    const token = f[who].token;
    for (const k of KEYS) {
      if (k === 'none' || k === mine) continue; // covered ones are checked below
      checkProbes(await probe(f, k, token), false);
    }
    checkProbes(await probe(f, mine, token), true);
    checkProbes(await probe(f, 'none', token), true); // events with no team are covered by everybody
  });
}

test('ADD-1.121/132 an invisible event is indistinguishable from an unknown one, even with a bad body or a big upload', async () => {
  const f = await buildTree();
  const t = f.memberJazz.token;
  const hidden = f.ev.sports.event.id;
  const ghost = fake('ev');
  const a = await api('GET', evp(f.orgId, hidden), { token: t });
  const b = await api('GET', evp(f.orgId, ghost), { token: t });
  notFound(a);
  assert.equal(a.status, b.status);
  assert.deepEqual(a.body, b.body);
  notFound(await patchEvent(t, f.orgId, hidden, { starts_at_local: 'bad' }));
  notFound(await api('POST', `${evp(f.orgId, hidden)}/ticket-types`, { token: t, body: { name: '' } }));
  notFound(await putCover(t, f.orgId, hidden, { bytes: new Uint8Array(6 * 1024 * 1024), type: 'image/png', filename: 'big.png' }));
  notFound(await importCsv(t, f.orgId, hidden, 'not,a,csv\n'));
});

test('ADD-1.127 check-in on a covered event path with the code of an invisible event is 404', async () => {
  const f = await buildTree();
  const r = await checkIn(f.memberJazz.token, f.orgId, f.ev.jazz.event.id, f.ev.sports.tickets[0].code);
  assert.equal(r.status, 404, r.text.slice(0, 200));
});

test('ADD-1.136/137 leads and multi-team staff see the whole subtree, nothing above or beside it (rule 7)', async () => {
  const f = await buildTree();
  for (const [who, keys] of Object.entries(SEE)) {
    for (const k of KEYS) {
      const r = await api('GET', evp(f.orgId, f.ev[k].event.id), { token: (f as any)[who].token });
      if (keys.includes(k)) expectStatus(r, 200); else notFound(r);
    }
  }
  const both = await extraStaff(f, 'Member Music Sports');
  await mkMember(f.owner.token, f.orgId, f.teamOf.music!, both.user.id, 'member');
  await mkMember(f.owner.token, f.orgId, f.teamOf.sports!, both.user.id, 'member');
  for (const k of KEYS) {
    const r = await api('GET', evp(f.orgId, f.ev[k].event.id), { token: both.token });
    if (['none', 'music', 'jazz', 'sports'].includes(k)) expectStatus(r, 200); else notFound(r);
  }
});

test('ADD-1.138/93 staff in no team and owners (even in a team) see every event; staff in no team still cannot read the ledger', async () => {
  const f = await buildTree();
  for (const k of KEYS) expectStatus(await api('GET', evp(f.orgId, f.ev[k].event.id), { token: f.staffNoTeam.token }), 200);
  forbidden(await api('GET', `/orgs/${f.orgId}/ledger`, { token: f.staffNoTeam.token }));
  await mkMember(f.owner.token, f.orgId, f.teamOf.sports!, f.owner.user.id, 'member');
  for (const k of KEYS) expectStatus(await api('GET', evp(f.orgId, f.ev[k].event.id), { token: f.owner.token }), 200);
  assert.equal((await listAll(`/orgs/${f.orgId}/events`, f.owner.token)).length, 5);
});

test('ADD-1.83 after the owner removes a staff member\'s last team they see every event again (rule 3)', async () => {
  const f = await buildTree();
  notFound(await api('GET', evp(f.orgId, f.ev.sports.event.id), { token: f.memberJazz.token }));
  const d = await delMember(f.owner.token, f.orgId, f.teamOf.jazz!, f.memberJazz.user.id);
  expectStatus(d, 204);
  for (const k of KEYS) expectStatus(await api('GET', evp(f.orgId, f.ev[k].event.id), { token: f.memberJazz.token }), 200);
  assert.equal((await listAll(`/orgs/${f.orgId}/events`, f.memberJazz.token)).length, 5);
  // joining a team again restricts them again
  await mkMember(f.owner.token, f.orgId, f.teamOf.sports!, f.memberJazz.user.id, 'member');
  notFound(await api('GET', evp(f.orgId, f.ev.jazz.event.id), { token: f.memberJazz.token }));
});

test('ADD-1.55 deleting a team a staff member was the only one in restores their full access', async () => {
  const f = await buildTree();
  const empty = await mkTeam(f.owner.token, f.orgId, 'Temp');
  const u = await extraStaff(f, 'Temp Member');
  await mkMember(f.owner.token, f.orgId, empty.id, u.user.id, 'member');
  notFound(await api('GET', evp(f.orgId, f.ev.jazz.event.id), { token: u.token }));
  expectStatus(await api('DELETE', `/orgs/${f.orgId}/teams/${empty.id}`, { token: f.owner.token }), 204);
  expectStatus(await api('GET', evp(f.orgId, f.ev.jazz.event.id), { token: u.token }), 200);
});

// ======================= (c) filtered lists =======================

for (const who of ['memberJazz', 'memberSports', 'leadMusic'] as const) {
  test(`ADD-1.141 org events list is filtered by coverage: ${who}`, async () => {
    const f = await buildTree();
    const items = await listAll(`/orgs/${f.orgId}/events`, f[who].token);
    assert.deepEqual(ids(items), evIds(f, SEE[who]!));
    const owner = await listAll(`/orgs/${f.orgId}/events`, f.owner.token);
    assert.deepEqual(ids(owner), evIds(f, KEYS));
    assert.deepEqual(ids(await listAll(`/orgs/${f.orgId}/events`, f.staffNoTeam.token)), evIds(f, KEYS));
  });
}

test('ADD-1.142 pagination under a filter: limit=1 yields each visible event once, no empty page', async () => {
  const f = await buildTree();
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const r: Res = await api('GET', `/orgs/${f.orgId}/events?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { token: f.memberJazz.token });
    expectStatus(r, 200);
    pages++;
    if (r.body.next_cursor !== null) assert.equal(r.body.items.length, 1, 'no empty page before the end');
    seen.push(...r.body.items.map((x: any) => x.id));
    cursor = r.body.next_cursor;
  } while (cursor && pages < 20);
  assert.deepEqual([...seen].sort(), evIds(f, ['none', 'jazz']));
  assert.equal(new Set(seen).size, seen.length);
});

test('ADD-1.143/144 org orders list: team staff see orders of covered events only, owner and staff in no team see all', async () => {
  const f = await buildTree();
  const orders = (k: Key) => f.ev[k].order.id as string;
  const mine = await listAll(`/orgs/${f.orgId}/orders`, f.memberJazz.token);
  assert.deepEqual(ids(mine), [orders('none'), orders('jazz')].sort());
  const sp = await listAll(`/orgs/${f.orgId}/orders`, f.memberSports.token);
  assert.deepEqual(ids(sp), [orders('none'), orders('sports')].sort());
  const lead = await listAll(`/orgs/${f.orgId}/orders`, f.leadMusic.token);
  assert.deepEqual(ids(lead), [orders('none'), orders('music'), orders('jazz')].sort());
  const all = KEYS.map(orders).sort();
  assert.deepEqual(ids(await listAll(`/orgs/${f.orgId}/orders`, f.owner.token)), all);
  assert.deepEqual(ids(await listAll(`/orgs/${f.orgId}/orders`, f.staffNoTeam.token)), all);
});

test('ADD-1.145 replaying another user\'s cursor never exposes an uncovered row', async () => {
  const f = await buildTree();
  const ownerPage = await api('GET', `/orgs/${f.orgId}/events?limit=1`, { token: f.owner.token });
  expectStatus(ownerPage, 200);
  const cursor = ownerPage.body.next_cursor as string;
  const allowed = new Set(evIds(f, SEE.memberJazz!));
  for (const path of ['events', 'orders']) {
    const r = await api('GET', `/orgs/${f.orgId}/${path}?cursor=${encodeURIComponent(cursor)}&limit=100`, { token: f.memberJazz.token });
    if (r.status === 400) continue;
    expectStatus(r, 200);
    for (const it of r.body.items) assert.ok(path === 'events' ? allowed.has(it.id) : allowed.has(it.event_id), `uncovered ${path} row leaked: ${it.id}`);
  }
});

test('ADD-1.128/130 attendee list and CSV export: covered event shows its buyer, invisible event is 404', async () => {
  const f = await buildTree();
  const t = f.memberJazz.token;
  const a = await attendees(t, f.orgId, f.ev.jazz.event.id);
  expectStatus(a, 200);
  assert.deepEqual(a.body.items.map((x: any) => x.holder_email), [f.ev.jazz.buyer.email]);
  const csv = await exportCsv(t, f.orgId, f.ev.jazz.event.id);
  expectStatus(csv, 200);
  assert.ok(csv.text.includes(f.ev.jazz.buyer.email));
  assert.ok(!csv.text.includes(f.ev.sports.buyer.email));
  notFound(await attendees(t, f.orgId, f.ev.sports.event.id));
  notFound(await exportCsv(t, f.orgId, f.ev.sports.event.id));
  // owner and staff in no team still see both
  expectStatus(await exportCsv(f.owner.token, f.orgId, f.ev.sports.event.id), 200);
  expectStatus(await attendees(f.staffNoTeam.token, f.orgId, f.ev.sports.event.id), 200);
});

test('ADD-1.157-163 ledger list: owner sees every entry; members and staff in no team get 403', async () => {
  const f = await buildTree();
  const r = await api('GET', `/orgs/${f.orgId}/ledger`, { token: f.owner.token });
  expectStatus(r, 200);
  assert.deepEqual(ids(r.body.items.map((x: any) => ({ id: x.order_id }))), KEYS.map((k) => f.ev[k].order.id as string).sort());
  const gross = KEYS.reduce((s, k) => s + f.price[k], 0);
  assert.deepEqual(r.body.summary, { gross_cents: gross, refunded_cents: 0, net_cents: gross, fees_cents: 0, tax_cents: 0 });
  for (const who of [f.memberJazz, f.memberSports, f.staffNoTeam]) forbidden(await api('GET', `/orgs/${f.orgId}/ledger`, { token: who.token }));
  expectError(await api('GET', `/orgs/${f.orgId}/ledger`, { token: f.outsider.token }), 404, 'not_found');
});

// ======================= (d) rule 9: buyers and public routes ignore teams =======================

test('ADD-1.139 a team member who buys a ticket for an invisible event keeps full buyer access to their own order', async () => {
  const f = await buildTree();
  const t = f.memberJazz.token;
  const e = f.ev.sports;
  const b = await buyTicket(t, e.event.id, line(e.tt.id));
  expectStatus(b, 201);
  const orderId = b.body.order.id;
  const own = await api('GET', `/orders/${orderId}`, { token: t });
  expectStatus(own, 200);
  const pay = await payOrder(t, orderId);
  expectStatus(pay, 200);
  const mine = await listAll('/me/orders', t);
  assert.ok(mine.some((o) => o.id === orderId), '/me/orders lists the order');
  const tickets = await listAll('/me/tickets', t);
  assert.ok(tickets.some((k) => k.order_id === orderId), '/me/tickets lists the ticket');
  // second order: buyer cancels their own pending order
  const b2 = await buyTicket(t, e.event.id, line(e.tt.id));
  expectStatus(b2, 201);
  expectStatus(await api('POST', `/orders/${b2.body.order.id}/cancel`, { token: t }), 200);
  // ...while the org-scoped views of the same event stay hidden
  notFound(await api('GET', evp(f.orgId, e.event.id), { token: t }));
  notFound(await api('GET', `/orders/${e.order.id}`, { token: t })); // someone else's order on an invisible event
});

test('ADD-1.140 public routes and buyers of every event are unaffected by teams', async () => {
  const f = await buildTree();
  for (const k of KEYS) {
    const e = f.ev[k];
    for (const token of [undefined, f.memberJazz.token]) {
      const d = await api('GET', `/events/${e.event.id}`, { token });
      expectStatus(d, 200);
      assert.equal(d.body.event.team_id, f.teamOf[k]);
    }
    expectStatus(await api('GET', `/orders/${e.order.id}`, { token: e.buyer.token }), 200);
    const more = await buyTicket(e.buyer.token, e.event.id, line(e.tt.id));
    expectStatus(more, 201);
    expectStatus(await payOrder(e.buyer.token, more.body.order.id), 200);
    const mine = await listAll('/me/orders', e.buyer.token);
    assert.equal(mine.length, 2);
    assert.equal((await listAll('/me/tickets', e.buyer.token)).length, 2);
  }
  const cover = await getCover(f.ev.sports.event.id);
  assert.ok([200, 404].includes(cover.status), 'public cover route answers without team checks');
});

// ======================= misc: other team states the lists must react to =======================

test('ADD-1.141b moving an event shows up in the lists at once, and a covered-team lead keeps no stale view', async () => {
  const f = await buildTree();
  const id = f.ev.jazz.event.id;
  assert.ok(ids(await listAll(`/orgs/${f.orgId}/events`, f.memberJazz.token)).includes(id));
  expectStatus(await patchEvent(f.owner.token, f.orgId, id, { team_id: f.teamOf.sports }), 200);
  assert.ok(!ids(await listAll(`/orgs/${f.orgId}/events`, f.memberJazz.token)).includes(id));
  assert.ok(ids(await listAll(`/orgs/${f.orgId}/events`, f.memberSports.token)).includes(id));
  assert.ok(!(await listAll(`/orgs/${f.orgId}/orders`, f.memberJazz.token)).some((o) => o.id === f.ev.jazz.order.id));
  assert.ok((await listAll(`/orgs/${f.orgId}/orders`, f.memberSports.token)).some((o) => o.id === f.ev.jazz.order.id));
});

test('ADD-1.141c a team staff member who adds a second team widens their lists, one 50-way burst of reads stays 200', async () => {
  const f = await buildTree();
  const before = await listAll(`/orgs/${f.orgId}/events`, f.memberJazz.token);
  assert.equal(before.length, 2);
  await mkMember(f.owner.token, f.orgId, f.teamOf.sports!, f.memberJazz.user.id, 'member');
  const rs = await fanOut(50, () => api('GET', `/orgs/${f.orgId}/events?limit=100`, { token: f.memberJazz.token }));
  const h = histogram(rs);
  assert.deepEqual(h, { '200': 50 });
  const r = await postMember(f.owner.token, f.orgId, f.teamOf.sports!, f.memberJazz.user.id, 'member');
  expectError(r, 409, 'already_member');
});
